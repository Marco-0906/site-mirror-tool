# Site Mirror

A local HTML interface plus a Node.js/Playwright backend that renders a public website, captures browser-loaded files, rewrites many resource references for local hosting, and exports a ZIP.

## Requirements

- Node.js 18 or newer
- npm
- Internet access for installing dependencies and downloading Chromium

## Run

```bash
cd site-mirror-tool
npm install
npx playwright install chromium
npm start
```

Open **http://127.0.0.1:4173** in your browser.

On Linux, Playwright may ask for browser system libraries. If Chromium reports missing shared libraries, install the dependencies with:

```bash
npx playwright install-deps chromium
```

## Use

1. Enter a public HTTP/HTTPS URL.
2. Choose crawl depth, page limit, and an optional wait for animations/lazy loading.
3. Start the capture and wait for the ZIP link.
4. Extract the ZIP.
5. Start a local web server in the extracted folder:

```bash
python3 -m http.server 8000
```

6. Open **http://localhost:8000**.

## What it captures

- Rendered DOM after client-side JavaScript has run
- Browser-requested CSS, JavaScript, images, SVGs, fonts, media, and many fetch/XHR resources
- Common lazy-loaded images triggered by scrolling
- Same-origin HTML links up to the selected depth
- Many relative asset references and same-origin page links rewritten for offline use

## Limitations

No general-purpose tool can make every website work exactly as it does online. Server-side features, login sessions, non-captured API calls, WebSockets, service-worker behavior, DRM, remote databases, third-party integrations, anti-bot challenges, and content generated only after user-specific interactions may not be reproducible. Complex canvas/WebGL scenes may depend on live services or data that are not part of the page's static assets. The tool preserves captured source assets rather than recreating missing source code.

The tool does not attempt to bypass authentication, paywalls, bot checks, or access controls. It blocks private-network destinations to reduce server-side request forgery risk. Use it only for websites and content you are authorized to archive.

## Notes

- The browser capture is performed locally on your machine. The tool does not upload the captured site to a third-party server.
- Exports are written to the local `exports/` folder.
- The default maximum is 50 pages. Individual resource files are capped at 25 MB and captured assets at approximately 250 MB per job.
