# Research Reader

An Edge (or Chrome) extension for reading any material on the web. You can highlight any webpage, see your reading trail in the order you read it, and keep a queue of links to read next.

## Install (2 minutes)

1. Open `edge://extensions`.
2. Turn on **Developer mode** (bottom left).
3. Click **Load unpacked** and choose the `extension` folder in this project.
4. Pin the extension to the toolbar. Click its icon, or press **Alt+Shift+R**, to open the side panel.

Tabs that were already open need a reload before you can highlight on them.

## Using it

**Highlighting**
- Select text and a small toolbar appears. Pick a color, or choose **✎ Note** to highlight and add a note.
- Click an existing highlight to change its color, edit its note, or delete it.
- **Alt+Shift+H** highlights the selection. You can also right-click and choose **Highlight selection**.
- Highlights come back when you revisit the page, even if its text has shifted a little.

**Side panel**
- **Page** shows the current page: set its status (Reading / Done / Later), write notes, and see its highlights in page order. It also lists **every link on the page in order, grouped by heading**, with ✓/◐ marks for what you have read and a progress bar. Use **+ Queue all** to queue a whole section.
- **Trail** shows every page you have read. The tree view nests each page under the page you opened it from. The timeline view lists visits by day.
- **Queue** is your ordered reading list. Drag to reorder, click **▶ Open next**, and **Clear done** to remove finished items.
- **Highlights** lets you search everything you have highlighted, filter by color, and export to Markdown.
- **⚙ Settings** controls which sites are tracked, and lets you export or import a backup.

**Suggested workflow** open a page and go to the **Page** tab. Click **+ Queue all** on the sections you want to work through, then use **▶ Open next**. Links on subsequent pages also get ✓/◐ marks as you go.

## Notes
- Currently a default site for my use is tracked by default. Add more sites in Settings, such as `arxiv.org`, `lilianweng.github.io` or `distill.pub`. Any page you highlight is always added. Pages you open from a tracked page are added too, so an arXiv paper linked from a post shows up under that post.
- Data is stored only in this browser (`chrome.storage.local`). Use **Export backup** now and then.
- Rendered math (MathJax/KaTeX) can't be highlighted. Text around it can.
- PDFs open in Edge's own viewer, so keep using Edge's built-in highlighter for those.
