# Panel sidecar

`panel/index.html` is shown in a frame without an origin, a network or access to the app. Its style sheets and scripts have
to be `.css` and `.js` files next to it; pictures and fonts are `data:` addresses. Nothing is loaded from elsewhere.

`panel/app.js` shows all five requests of `orca-sidecar-panel/v1`:

```js
parent.postMessage({ protocol: 'orca-sidecar-panel/v1', id: 1, method: 'getContext', params: {} }, '*')
// answer: { protocol, id: 1, ok: true, result: { sidecar, theme, data, permissions, actions } }
// or:     { protocol, id: 1, ok: false, error: 'why not' }
```

Try it with `orca-lite sidecar validate .`, `pack`, `install` and `trust`. The page shows only after you approved the hash of
all files, and any changed byte asks again.
