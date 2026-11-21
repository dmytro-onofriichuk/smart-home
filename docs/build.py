"""Збирає модулі з src/ у два звичайні скрипти (працюють і з file://, і з хостингу).
Запуск: python build.py"""
import re, pathlib
ROOT = pathlib.Path(__file__).parent
SRC = ROOT / 'src'
OUT = ROOT / 'assets' / 'js'
BUNDLES = {
    'landing.bundle.js': ['config.js', 'sim.js', 'charts.js', 'ai.js', 'landing.js'],
    'app.bundle.js': ['config.js', 'secure.js', 'mqtt.js', 'sim.js', 'charts.js', 'ai.js', 'app.js'],
}
def strip(code):
    code = re.sub(r"^import .*?;\s*$", "", code, flags=re.M)        # import ... from '...';
    code = re.sub(r"^export (?=(const|class|function|async function|let))", "", code, flags=re.M)
    code = code.replace("'use strict';", "")
    return code
OUT.mkdir(parents=True, exist_ok=True)
for name, files in BUNDLES.items():
    parts = [f"// ===== {f} =====\n" + strip((SRC / f).read_text(encoding='utf-8')) for f in files]
    body = "\n".join(parts)
    (OUT / name).write_text("// Згенеровано build.py з папки src/. Редагуйте файли в src/.\n(() => {\n'use strict';\n" + body + "\n})();\n", encoding='utf-8')
    print('built', name, len(body), 'chars')
