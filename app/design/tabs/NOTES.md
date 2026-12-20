# Koa's unread total on the pane row and the tab (2026-12-19, unit "unreadtotal")

The user approved the count on the sidebar pane row (trailing slot)
and after the tab's title. Not chosen yet: the tab's style.

- Sidebar pane row (designer): the record label's font
  (`metrics.code`), `theme.ink`, no pill; it replaces the clock while
  above 0; cap "99+".
- Tab variants in `unread-count.html`: A plain semibold number, B
  neutral capsule (14pt high, foreground at 14% alpha), C red badge.
  The designer recommends B: A reads as part of a title that ends in
  a digit, C reads as an error beside the status dot.
