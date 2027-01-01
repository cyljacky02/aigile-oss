import assert from 'node:assert/strict';
import { localSnapshot } from '../src/reviews/review-local.ts';
import { fetchReviewChanges, includesCommit, testGitHubRepo } from '../src/reviews/review-manifest.ts';
const repo = { url:'https://github.com/example/demo.git' };
const version = '1'.repeat(40);
const files = [{ filename:'example.js', status:'modified', additions:600, deletions:0, patch:'@@ -0,0 +1,600 @@\n' + '+fixture\n'.repeat(600) }];
const fetchImpl = async (url, opts) => {
  assert.equal(new URL(url).hostname,'api.github.com');
  assert.equal(opts.redirect,'manual');
  return Response.json({sha:version,parents:[{sha:'2'.repeat(40)}],files});
};
const metadata = await fetchReviewChanges(repo,version,{fetchImpl});
assert.equal(metadata.patches.length,0);
assert.equal(metadata.manifest.files[0].added,600);
const rich = await fetchReviewChanges(repo,version,{fetchImpl,allowContent:true});
assert.equal(rich.patches[0].lines.length,500);
assert.equal(rich.manifest.files[0].truncated,true);
await assert.rejects(fetchReviewChanges(repo,'not-a-sha',{fetchImpl}));
await assert.rejects(fetchReviewChanges({url:'https://github.com.evil.test/team/repo'},version,{fetchImpl}));
await assert.rejects(fetchReviewChanges(repo,version,{fetchImpl:async()=>Response.json({}, {status:404})}),/找不到/);
await assert.rejects(fetchReviewChanges(repo,version,{fetchImpl:async()=>Response.json({sha:'3'.repeat(40),files})}),/版本/);
const urls = [];
assert.equal((await testGitHubRepo(repo.url,'topic/one',async url=>{
  urls.push(url);
  return Response.json({full_name:'example/demo',default_branch:'main',commit:{sha:version}});
})).branch,'topic/one');
assert.equal(urls[1],'https://api.github.com/repos/example/demo/branches/topic%2Fone');
{ // 上限：全部內容 2 MB、一行 60,000 位元組、GitHub 一次回應 8 MB；格式不對的不送出去
  const big = Array.from({ length: 6 }, (_, i) => ({ filename: `f${i}`, status: 'added', additions: 1, deletions: 0, patch: Array(10).fill('x'.repeat(50_000)).join('\n') }));
  const answer = body => async () => Response.json({ sha: version, files: big, ...body }), all = await fetchReviewChanges(repo, version, { allowContent: true, fetchImpl: answer({}) });
  assert.deepEqual([all.manifest.byteLimit, all.patches.map(({ lines }) => lines.length), all.manifest.files.map(({ truncated }) => truncated)], [true, [10, 10, 10, 10, 1], [false, false, false, false, true, true]]);
  const wide = await fetchReviewChanges(repo, version, { allowContent: true, fetchImpl: answer({ files: [{ ...big[0], patch: `a\n${'x'.repeat(60_000)}\nb` }] }) }); assert.deepEqual([wide.manifest.byteLimit, wide.patches], [false, [{ index: 0, lines: ['a'] }]]);
  await assert.rejects(fetchReviewChanges(repo, version, { fetchImpl: answer({ pad: 'x'.repeat(8 * 1024 * 1024) }) }), /大小上限/);
  await assert.rejects(fetchReviewChanges(repo, 'f'.repeat(64), { fetchImpl: () => assert.fail('不該送出去') }), /差異指紋/);
  // 候選版本裡有沒有這個提交
  const [child, target] = ['a'.repeat(40), 'b'.repeat(40)], compare = body => includesCommit(repo, child, target, { fetchImpl: async () => Response.json({ base_commit: { sha: child }, merge_base_commit: { sha: child }, status: 'ahead', ...body }) });
  assert.deepEqual([await compare({}), await compare({ status: 'identical' }), await compare({ status: 'diverged' }), await compare({ merge_base_commit: { sha: target } }), await includesCommit(repo, child, child)], [true, true, false, false, true]); await assert.rejects(compare({ base_commit: { sha: target } }), /不符/); await assert.rejects(compare({ status: 'x' }), /不符/); await assert.rejects(includesCommit(repo, 'a', target), /完整的 commit SHA/);
  // 本機算好的
  const origin = 'o', file = { origin, name: 'a', status: 'M', added: 1, removed: 0 }, body = { version, files: [file], repositories: [{ origin, fingerprint: 'c'.repeat(64) }] }, invalid = message => new Error(message);
  const read = (more = {}, content = true, origins = [origin]) => localSnapshot({ ...body, ...more }, version, origins, content, invalid), refused = (pattern, ...args) => assert.throws(() => read(...args), pattern);
  assert.deepEqual(read({ files: [{ ...file, lines: ['x'], previousName: 'b', binary: true, totalLines: 1.5 }], byteLimit: true }), { manifest: { version, repositories: [{ origin, fingerprint: 'c'.repeat(64) }], source: 'local', byteLimit: true, files: [{ name: 'a', origin, status: 'M', added: 1, removed: 0, previousName: 'b', binary: true, truncated: false, totalLines: undefined }], contentAllowed: true }, patches: [{ index: 0, lines: ['x'] }] });
  const at = (sha, base) => ({ repositories: [{ origin, fingerprint: 'c'.repeat(64), sha, base }] }); assert.equal(read(at(version, null)).manifest.base, null);
  refused(/版本或檔案數/, { version: 'x' }); refused(/版本或檔案數/, { files: 'x' }); refused(/版本或檔案數/, { files: Array(3001).fill(file) });
  for (const bad of [null, { origin: 'else' }, { name: '' }, { name: 'x'.repeat(2049) }, { status: 'X' }, { added: -1 }, { removed: 1.5 }]) refused(/統計格式/, { files: [bad && { ...file, ...bad }] });
  refused(/不接受/, { files: [{ ...file, lines: [] }] }, false); refused(/不接受/, { files: [{ ...file, lines: Array(501).fill('x') }] }); refused(/差異格式/, { files: [{ ...file, lines: [1] }] }); refused(/單行/, { files: [{ ...file, lines: ['x'.repeat(60_000)] }] }); refused(/2 MB/, { files: Array(5).fill({ ...file, lines: Array(10).fill('x'.repeat(50_000)) }) });
  refused(/指紋/, { repositories: [] }); refused(/指紋/, { repositories: [{ origin, fingerprint: 'x' }] }); refused(/提交範圍/, at('a'.repeat(40), null)); refused(/提交範圍/, at('x', null)); refused(/提交範圍/, at(version, 'x')); refused(/清單超過/, { files: Array(300).fill({ ...file, name: 'x'.repeat(2000) }) });
}
console.log('GitHub review snapshots, restricted statistics, error handling and connection checks passed');

process.env.AIGILE_MCP_NO_MAIN = '1';
const { collectLocalReview } = await import('../public/aigile-mcp.mjs');
const diff = Buffer.from('diff --git a/sample b/sample\n--- a/sample\n+++ b/sample\n@@ -1 +1 @@\n-old\n+new\n');
const fake = origin => ({origin, git:(...args)=>args.includes('--numstat') ? Buffer.from('1\t1\tsample\0') : diff});
const repos = [fake('https://github.com/example/platform'),fake('https://github.com/example/oss')];
const {createHash} = await import('node:crypto');
const combined = createHash('sha256').update(diff).update(diff).digest('hex');
const two = collectLocalReview(repos,combined,true);
assert.equal(two.repositories.length,2);
assert.equal(two.files[1].lines.at(-1),'+new');
assert.equal(collectLocalReview(repos,combined,false).files[0].lines,undefined);
assert.throws(()=>collectLocalReview(repos,'a'.repeat(64),true),/指紋/);

const {prepareReview} = await import('../public/aigile-mcp.mjs');
assert.deepEqual(prepareReview({version,origin:'untrusted'}),{args:{version},repos:[]});
assert.throws(()=>prepareReview({worktrees:[]}));
assert.throws(()=>prepareReview({worktree:'wrong'},()=>{throw new Error('missing')}));
assert.deepEqual(prepareReview({worktrees:['platform','oss']},origin=>({origin})).args.origins,['platform','oss']);
