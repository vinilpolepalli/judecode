"""maploop.py LOG LIST : adds the undefined symbols the linker named to LIST, by framework. Prints how many were new."""
import re, sys, collections
log, path = sys.argv[1:]
have = collections.defaultdict(set)
try:
    for line in open(path):
        name, _, syms = line.strip().partition(":")
        have[name] |= set(syms.split())
except FileNotFoundError:
    pass
rules = [
    (r"_OBJC_(META)?CLASS_\$_NS(Pasteboard|Image|Application|Workspace|Color|Screen|Event|BitmapImageRep|Appearance|RunningApplication)", "AppKit"),
    (r"_NSPasteboard|_NSApp", "AppKit"),
    (r"_OBJC_(META)?CLASS_\$_|_NS", "Foundation"),
    (r"_objc_|_sel_|_class_|_object_|_method_|_ivar_|_protocol_|_imp_|_property_|__objc", "libobjc"),
    (r"_iconv|_libiconv", "libiconv"),
    (r"_FSEvent|_LS", "CoreServices"),
    (r"_Sec|_kSec|_SSL", "Security"),
    (r"_SC|_kSC", "SystemConfiguration"),
    (r"_IO|_kIO", "IOKit"),
    (r"_CGImage(Source|Destination)|_kCGImage", "ImageIO"),
    (r"_CG|_kCG", "CoreGraphics"),
    (r"_CT|_kCT", "CoreText"),
    (r"_CF|_kCF|___CF", "CoreFoundation"),
]
new, other = 0, []
for sym in sorted(set(re.findall(r"undefined symbol: (\S+)", open(log).read()))):
    for pattern, name in rules:
        if re.match(pattern, sym):
            if sym not in have[name]:
                have[name].add(sym); new += 1
            break
    else:
        other.append(sym)
open(path, "w").write("".join(f"{n}: {' '.join(sorted(s))}\n" for n, s in sorted(have.items())))
print("new", new, "unplaced", other[:40])
