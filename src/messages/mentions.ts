// 內文的 @名字·短代碼 與 @名字。
// 有短代碼就是指定那位；沒有的話，只有一位叫這個名字才算，同名的列出來，不猜也不誤喚醒
import type { Person } from "../api.ts";

type Named = Pick<Person, "id" | "name" | "code">;
interface Hit<Member> {
  at: number;
  name: string;
  candidates: Member[];
}

const blank = (text: string, from: number, length: number) =>
  text.slice(0, from) + " ".repeat(length) + text.slice(from + length);
const longestFirst = (a: string, b: string) => b.length - a.length;

/** selfId：不算自己 */
export function parseMentions<Member extends Named>(
  text: string,
  members: Member[],
  { selfId }: { selfId: string },
) {
  const codedIds = new Set<string>();
  const ambiguous: Hit<Member>[] = [];
  if (!text.includes("@")) return { codedIds: [], ambiguous };
  let rest = text;
  /** 找出每一個 tag，認得的換成空白，後面才不會再算一次。isPart：後面接的字表示其實是別的名字 */
  function take(
    tag: string,
    isPart: (next: string) => boolean,
    found: (at: number) => void,
  ) {
    const wanted = tag.toLowerCase();
    let from = 0;
    for (;;) {
      const at = rest.toLowerCase().indexOf(wanted, from);
      if (at < 0) return;
      from = at + tag.length;
      if (isPart(rest[from] ?? "")) continue;
      rest = blank(rest, at, tag.length);
      found(at);
    }
  }

  const named = members
    .filter(({ name }) => name)
    .sort((a, b) => longestFirst(a.name, b.name));
  for (const { id, name, code } of named) {
    const short = String(code || "").trim();
    if (!short) continue;
    take(
      `@${name}·${short}`,
      (next) => /[A-Za-z0-9]/.test(next),
      () => {
        if (id !== selfId) codedIds.add(id);
      },
    );
  }

  const groups = Map.groupBy(
    members.filter(({ name }) => name),
    ({ name }) => name.toLowerCase(),
  );
  for (const key of [...groups.keys()].sort(longestFirst)) {
    const candidates = groups.get(key) ?? [];
    const [{ name }] = candidates;
    take(
      `@${name}`,
      (next) => next === "·",
      (at) => {
        const isNew = !ambiguous.some((hit) => hit.name.toLowerCase() === key);
        if (candidates.length > 1 && isNew)
          ambiguous.push({ at, name, candidates });
      },
    );
  }
  ambiguous.sort((a, b) => a.at - b.at);
  return { codedIds: [...codedIds], ambiguous };
}
