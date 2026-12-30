In a pane of Kido.app, an app can give its own context menu, connect its page to the rows of the sidebar, and take part in a voice chat. Outside Kido.app the same code runs, and these features do nothing.

The page also gets the user's colours and font as CSS variables, such as `--ko-bg` and `--ko-fg`. [Webview SDK](../apps/#the-theme) lists them. A browser does not set them, so give each one a fallback: `var(--ko-bg, white)`.
