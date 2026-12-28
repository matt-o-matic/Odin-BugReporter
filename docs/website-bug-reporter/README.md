# Design prototypes

The two interactive design reviews use fictional data. They run independently of the reporting service. The templates, editor, and Python builders are included. The builders use a local copy of Mermaid, and the reference cards link to the original sites. Third-party screenshots and personal review notes are omitted.

From the repository root, with Python 3 and npm installed, run

```sh
cd docs/website-bug-reporter
npm install --prefix . --no-save --ignore-scripts mermaid@11.17.2
python3 design-v1/build_review.py
python3 design-v2/build_review.py
```

Open the resulting `review.html` in either directory. To carry your own feedback into the second prototype, save the first prototype's exported JSON as `design-v2/feedback-v1.json` and rebuild. The generated pages can contain that feedback. They stay local and are ignored by Git.
