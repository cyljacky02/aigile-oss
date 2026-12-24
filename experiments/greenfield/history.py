# Which fixes in the project's history changed only a stored value, a JSON key or 0/1? Prints candidates to read by hand.
import re,subprocess
g=lambda *a:subprocess.run(['git',*a],capture_output=True,text=True).stdout
ids=g('log','--no-merges','--format=%h','--','src').split(); fixes=0; hits=[]
for i in ids:
    subj=g('show','-s','--format=%s',i).strip()
    if not re.search(r'fix|修|bug|錯|wrong|correct',subj,re.I): continue
    fixes+=1; d=g('show','-U0','--format=',i,'--','src')
    for h in re.split(r'^@@.*$',d,flags=re.M)[1:]:
        old=[l[1:].strip() for l in h.split('\n') if re.match(r'-[^-]',l)]; new=[l[1:].strip() for l in h.split('\n') if re.match(r'\+[^+]',l)]
        for a,b in zip(old,new):
            q=r"'[^']*'|\"[^\"]*\"|\b[01]\b"
            if a!=b and re.sub(q,'~',a)==re.sub(q,'~',b) and re.search(r'status|kind|state|role|archived|visibility|=\s*[01]\b',a): hits.append((i,subj[:60],a[:190],b[:190]))
print(len(ids),'commits touch src,',fixes,'look like fixes,',len(hits),'candidate lines')
for h in hits[:40]: print(*h,sep='\n   ')
