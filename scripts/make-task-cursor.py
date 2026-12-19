"""Writes assets/cursors/clippy-blank.cur: a fully transparent cursor.

While Clippy rides the pointer during a task, every system pointer shape becomes
this one (src/main/task-pointer.ts), so Clippy himself is the pointer.
Run: python scripts/make-task-cursor.py
"""
import os, struct

def blank_cur(size=32):
    color = b'\x00\x00\x00\x00' * size * size          # BGRA, all transparent
    rowbytes = ((size + 31) // 32) * 4
    mask = b'\xff' * rowbytes * size                    # AND mask: all transparent
    hdr = struct.pack('<IiiHHIIiiII', 40, size, size * 2, 1, 32, 0, len(color) + len(mask), 0, 0, 0, 0)
    data = hdr + color + mask
    head = struct.pack('<HHH', 0, 2, 1)                 # type 2 = cursor, 1 image
    entry = struct.pack('<BBBBHHII', size, size, 0, 0, 0, 0, len(data), 6 + 16)  # hotspot 0,0
    return head + entry + data

out = os.path.join(os.path.dirname(__file__), '..', 'assets', 'cursors', 'clippy-blank.cur')
open(out, 'wb').write(blank_cur())
print(out)
