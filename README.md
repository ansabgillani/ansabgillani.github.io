# ansabgillani.github.io

Portfolio of Ansab Gillani, AI and software engineer in Berlin: https://ansabgillani.github.io

One static page: `index.html` plus images and fonts in `assets/`. No build step. Pushing to `main` publishes it.

Visits are measured with Umami. `assets/analytics.js` adds the events (listed at its top); `tests/` checks them in Chrome:

    npm i --no-save playwright-core && node --test tests/*.test.mjs

Fonts: Anton, Cooper Hewitt and Archivo, each under the SIL Open Font License (see `assets/fonts/`).
