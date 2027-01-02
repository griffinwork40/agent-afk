# Signal Paper for AFK Web

Signal Paper (41ed05b6b) supplies the sheet, warm palette, typography and voice marks. Quiet Signal (c0625ff85) supplies compact Waiting, Live and Earlier sections with separate selection and Resume buttons. Tidepool (3d65a5ffe) contributes pane-aware composer reflow and message actions that do not require hover. Empty groups disappear. Live groups open sessions, including idle ones; the badge describes current activity.

| Chromium capture | Light | Dark |
| --- | --- | --- |
| Desktop | [1440 × 900](light-desktop.png) | [1440 × 900](dark-desktop.png) |
| Mobile | [390 × 844](light-mobile.png) | [390 × 844](dark-mobile.png) |
| Navigation | [Mobile](light-mobile-nav.png) | [Mobile](dark-mobile-nav.png) |

## Accessibility acceptance evidence

Production bundle on loopback with synthetic fixtures, inspected using Playwright and axe. Counts below are per theme, not unique elements across screens.

* [x] Desktop transcript: 80 measured, 44 uncertain; mobile transcript: 28 measured, 17 uncertain. Minimum reported text ratio 7:1 in both themes. Drawer: 48 measured, none uncertain, minimum 7.69:1 light and 7.83:1 dark. Uncertain results are not passes.
* [x] No page overflow or outlying controls reported at 1440, 390 or 320 CSS pixels. Wide code scrolls locally. Reduced motion changed running animations from three to zero.
* [x] Desktop focus indicator probe flagged none of 35 tab stops per theme. Session selection and Resume use distinct buttons; status has text.
* [ ] Mobile drawer failed containment, Escape dismissal and focus return in both themes. Integrate #6225 before merge and repeat keyboard checks. Preserve its focus, label and contrast work when reconciling styles.
* [ ] Recheck #6223 activity, pending questions, queues and ordering after rebase. Retain #6228 model routing, #6231 stale tab handling and #6233 credential safeguards. This branch does not include those PRs.
* [ ] Manually check VoiceOver and NVDA reading order, announcements, keyboard paths, actual touch devices, forced colors, 200% text and 400% zoom. Review uncertain text, syntax and terminal colors, non-text boundaries, focus contrast and interactive states separately. No screen reader or blanket conformance claim.
