# Look samples for the new Jordan Stand Tall home page

Three sample home pages for the owner to choose from (Stage 2 of the rebuild plan). **Samples only: nothing here is used by the live site.**

**Decision, 3 December 2026: the owner chose B, Heritage** (his words: "Go with B"). The site's design kit should be built from `b-heritage.html`. A and C are kept for reference and for borrowing parts later.

| File | Direction |
| --- | --- |
| `a-polished-dark.html` | Today's dark look with the flag green and red, tidied up and made consistent. |
| `b-heritage.html` | Warm and light: sandstone, Petra rose, arches and woven patterns. |
| `c-game-night.html` | Loud and playful colour blocks. Games first, community second. |
| `index.html` | Comparison page: the three side by side, with phone/computer and English/Arabic switches. |

Every sample carries the same content so they compare fairly: menu bar with a phone menu, headline with "Sign in & play" and "Join the Discord", real numbers only (329 members and 38 online on the day they were made), all eight games each with a drawn picture, the community section, the three guides (tourism, government services, emergency numbers), the "not a political party" statement, a short FAQ and a footer.

## How they are built

- Each sample is one standalone HTML file: its own styles, its own inline SVG pictures, its own wording in English and Arabic. No build step, no framework.
- Fonts are the site's own files, loaded by relative path from `public/fonts`.
- The language follows the visitor's device; `?lang=ar` or `?lang=en` forces one. Arabic flips the whole page right to left.
- Buttons that would leave the page are not connected. They show a small "sample page" note instead.
- The pictures use a handful of colour variables (`--ak`, `--ap`, `--a1`, `--a2`, `--a3`, `--ab`, `--ab2`, `--am`, `--ah`), so one drawing takes on each sample's colours.
- The wording block (`T = { en: …, ar: … }`), the pictures and the small script are identical in all three files. If the wording changes, change it in all three.

## Looking at them

From the repository root:

```
python -m http.server 4321 --bind 127.0.0.1
```

then open `http://localhost:4321/docs/look-samples/index.html`.

## Sharing with the owner

`make-share-page.mjs` packs the comparison page, the three samples and the fonts into one file that can be published as a private page:

```
node docs/look-samples/make-share-page.mjs <output-folder>
```

## Checked

Each sample was opened at phone width (375) and computer width (1280) in English and Arabic, and tested for sideways overflow at 320, 360, 414, 768, 900, 1024 and 1440 pixels wide in both languages.
