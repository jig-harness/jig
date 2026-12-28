# Analytics: the pictures

Pictures for the design [Analytics, what came of the work](../../analytics.md).
They show an invented team and invented numbers. They are drawings of a page
that doesn't exist yet, not a landed design under [the rubric](../rubric.md).

| Picture | Shows |
| --- | --- |
| `week-desk`, `week-phone` | The week |
| `nocosts-phone` | The week for somebody without the right to costs |
| `month-desk`, `month-phone` | The month, for the person who pays or hands work over |
| `changes-desk`, `changes-phone` | The changes behind "Worth a look", and what one of them took |
| `trial-desk`, `trial-phone` | One trial that is done, and one that runs |

Each is in [pictures/](pictures/) in light and dark.

## The drawing itself

[drawing.html](drawing.html) holds every view and needs no network. Open it in
a browser from a checkout, where it finds the app's font. The switch between week, month, changes and trials works; the rest
is a picture. An address names a view and a theme, such as
`drawing.html#week-light`, `#nocosts-dark` or `#trial-light`.

Its header, icons, colours and font are those of the app
([packages/app/src](../../../packages/app/src)) on the day it was drawn. Every
number of the week is computed on the page from the rows in the script, by the
definitions in the design; to change a number, change a row. The usual ranges,
the month and the lines under "What else moved" are entered there by hand. The
two sides of the trial are drawn from a fixed seed, and the verdict is computed
from them.
