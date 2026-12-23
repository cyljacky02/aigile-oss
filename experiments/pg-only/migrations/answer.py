# Runs a command in a pseudo terminal and answers the first question: python3 answer.py down|enter command…
import os, pty, select, sys, time
keys = b"\x1b[B\r" if sys.argv[1] == "down" else b"\r"
pid, fd = pty.fork()
if pid == 0: os.execvp(sys.argv[2], sys.argv[2:])
out, sent, end = b"", False, time.time() + 40
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 1.0)
    if r:
        try: data = os.read(fd, 65536)
        except OSError: break
        if not data: break
        out += data
    elif not sent and (b"rename" in out or b"created" in out): os.write(fd, keys); sent = True
sys.stdout.write(out.decode("utf8", "replace")); sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
