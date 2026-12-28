"""Build the portable design review from local assets."""
from pathlib import Path
import base64
import json

ROOT = Path(__file__).resolve().parent
template = (ROOT / 'review.template.html').read_text(encoding='utf-8')
template = template.replace('/*EDITOR_V2*/', (ROOT / 'editor.js').read_text(encoding='utf-8'))
if (ROOT / 'feedback-v1.json').exists():
    feedback = json.loads((ROOT / 'feedback-v1.json').read_text(encoding='utf-8'))
    template = template.replace('/*PRIOR_FEEDBACK*/{}', json.dumps(feedback).replace('<', r'\u003c'))
assets = {}
for name in ['reference-linear.png', 'reference-marker.webp', 'reference-userback.webp', 'reference-sentry.png', 'reference-dribbble-shot.png']:
    path = ROOT / 'assets' / name
    if path.exists():
        mime = 'image/webp' if path.suffix == '.webp' else 'image/png'
        assets[name] = 'data:' + mime + ';base64,' + base64.b64encode(path.read_bytes()).decode('ascii')
mermaid = (ROOT.parent / 'node_modules' / 'mermaid' / 'dist' / 'mermaid.min.js').read_text(encoding='utf-8')
html = template.replace('/*ASSET_DATA*/{}', json.dumps(assets)).replace('/*MERMAID_BUNDLE*/', mermaid)
(ROOT / 'review.html').write_text(html, encoding='utf-8')
print('Built review.html; embedded assets:', len(assets))
