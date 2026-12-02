# Corabase brand book

Status: canonical since 2026-11-29. This is how Corabase looks, everywhere it
appears: corabase.dev, the docs, the admin panel, the Corabase Cloud console, the
social cards and the films.

It is meant to be followed literally. A value written here is the value in the
code, with the file that holds it. If the two ever disagree the code is what
ships, so the disagreement is a bug: fix the code or fix this file, in the same
commit. Section 13 lists the disagreements known today.

Where the detail lives:

| Question | File |
|---|---|
| What the brand looks like, and why | this file |
| The public version, for press and partners | [corabase.dev/brand](https://corabase.dev/brand) (`website/src/pages/brand.astro`) |
| Product UI tokens and components | `packages/ui/DESIGN.md`, `packages/ui/src/theme.css` |
| The live component reference | `/debug/ui` (`UIReferenceView`) |
| What each page of the site says | `website/SITE-STORY.md` |
| Voice, naming, banned words | `website/PRODUCT.md`, `SITE-STORY.md` §2 |

![The home hero on the dark ground](brand/hero-dark.jpg)
![The home hero on the light ground](brand/hero-light.jpg)

---

## 1. The idea

**A crystal of blue light on graphite.**

Corabase is infrastructure: a database, the rules that guard it, and the tools
built on top. The brand looks the way that should feel. Three words decide
every visual question:

- **Exact.** Hard edges, hairlines, a visible grid, monospace for anything
  measured. Nothing is rounded off, blurred or approximate. The ribbon is
  faceted, not smooth, for this reason.
- **Lit.** Colour arrives as light on a dark, quiet ground: one blue, used
  sparingly, and one piece of art per page that glows. Colour is never
  decoration spread evenly across a page.
- **Calm.** Large quiet type, generous space, almost no accent. The page is
  mostly graphite and type. When something is loud, it is the only loud thing
  in view.

The test for any new screen, slide or card: cover the logo. If it could belong
to another developer tool, it is missing one of the three.

## 2. The logo

**The mark** is an isometric cube drawn as a rounded hexagon, filled with flat
facets: cyan, blue, cobalt, ultramarine, violet, with small shards of coral,
blush and yellow. No gradients, no strokes, no outline. One file, byte for
byte, everywhere: `website/public/logo.svg` (also `favicon.svg`,
`img/corabase_logo.svg`, the console and the films).

**The wordmark** is the word "Corabase" set in Instrument Sans, weight 600,
tracking −0.02em, in the page's strongest ink. There is no drawn wordmark file;
it is always live text beside the mark.

| Rule | Value |
|---|---|
| Lockup | mark, then wordmark, on one baseline; gap = half the mark's width |
| Mark sizes in UI | 32px in a header or app bar, 28px in a footer or drawer |
| Minimum size | 16px (favicon). Below 24px use the mark alone, no wordmark |
| Clear space | half the mark's width on every side |
| Grounds | the same full-colour mark on dark and on light. There is no mono, white or inverted version |

Never:

- recolour the mark, or draw it in one colour
- put it on the coral or blue slabs, on a photograph, or on the ribbon's
  brightest facets; it sits on ground
- add a shadow, a glow, an outline or a container shape
- rotate, skew, stretch or animate its facets
- set the wordmark in bold, in caps, or in the blue

## 3. Colour

### 3.1 The proportions

A Corabase page is, by area, about **90% graphite and type, under 8% blue, and
one accent**. If a design needs more colour than that to feel finished, the
layout is the problem.

### 3.2 The blue

| Token | Value | Use |
|---|---|---|
| Primary | `#0070F4` | filled buttons, selection, focus, the active item |
| Primary as text on dark | `#359AFF` | links and accent type on dark grounds (`#0070F4` is 4.36:1 there, under AA) |
| Primary as text on light | `#0061C2` | links and accent type on light grounds (5.6:1) |
| Claim blue | `#0021C1` | the one blue slab per page (`.ground-claim`), white ink |

There is one blue. Do not introduce a second brand hue for a product, a plan,
a feature or a campaign.

### 3.3 Graphite

Every neutral sits on hue 258° at very low chroma (a cool grey, never a pure
or warm one). `packages/ui/test/neutral-hue.test.ts` enforces it.

| Role | Dark | Light |
|---|---|---|
| Ground (`--surface-frame`) | `#090A0C` | `#F1F3F6` |
| Sheet, the raised ground | `#111316` | `#F6F7F9` |
| Card | `#16181C` | `#FFFFFF` |
| Raised control | `#212429` | `#EDEFF3` |
| Strongest ink | `#FFFFFF` | `#090A0C` |
| Heading ink | `#F6F7F8` | `#0F1114` |
| Body copy | `#AEB3BA` | `#4A5057` |
| Muted | `#747A81` | `#646A71` |
| Hairline | white 5% | black 7.5% |
| Strong hairline | white 12% | black 13% |

The ground is never pure black and never pure white. Pure black kills the
shadow system; pure white is reserved for a card lifted off the light ground.

### 3.4 The colours of the art

The art is never made of the primary. `#0070F4` is the colour of the thing
you click, and it sits in front of the art; the art is drawn in colours chosen
to sit well with it. Two kinds qualify:

- **its neighbours**: other blues, azure, cyan, and white on the light ground
- **its complement**: orange, with yellow beside it. A warm facet next to the
  blue button makes the button look bluer.

Violet, ultramarine, pink and green do not qualify, and coral is reserved
(3.5).

Every palette the art is drawn in is built from those two kinds, and there
are five of them, named (section 5.2). Cyan `#36CCD6` is in all five: it is the
thread that makes them one family.

### 3.5 Accents

Each accent has one job. None of them is a general-purpose highlight.

| Accent | Value | Its one job |
|---|---|---|
| Cyan dot | `#53EAFD` (cyan-300) | the 6px dot that opens a hero badge or eyebrow |
| Coral | `#FB5066` | the closing slab (`.ground-close`), with near-black ink. Once per page |
| Emerald | emerald-400 | "live", "running", "copied" |
| Amber, red | Tailwind amber and red | "busy" and "failed" status only |

Coral never appears in the ribbon (its warm colours are orange and yellow), in a button, in a link or in a chart series
on a marketing page. A reader should meet it exactly once, at the ask.

The logo's other facets (yellow `#FFC600`, blush `#FF9A9E`, violet `#8B6AE6`)
exist as tokens for the 15-hue chip set and for data. They are not brand
colours and never fill a section.

### 3.6 Contrast

Body text is 4.5:1 or better against its actual ground; measure it against the
composited colour, not the token. White on raw `#0070F4` is 3.74:1, so the raw
blue is never a ground for body copy. A muted grey is only muted relative to a
ground: re-measure it when the ground changes.

## 4. Typography

| Face | Role |
|---|---|
| **Instrument Sans** (variable) | every heading, the wordmark, display type |
| **Inter** (variable) | body copy and all UI |
| **JetBrains Mono** | code, commands, every measured value, eyebrows and labels |

Weights are 400, 500 and 600. **600 is the ceiling; 700 does not exist in the
brand**, in the product, on the site, in a slide or in a film. Display type
separates itself by size and tracking, never by weight.

| Tier | Size | Line height | Tracking | Weight |
|---|---|---|---|---|
| Display 1 (home hero only) | 40 → 76px, fluid | 0.94 | −0.032em | 600 |
| Display 2 (page heroes, section heads) | 36 → 64px, fluid | 1.0 | −0.028em | 600 |
| Heading, 30px and up | | | −0.025em | 600 |
| Title, 20 to 24px | | | −0.018em | 600 |
| Heading, 18px and under | | | −0.01em | 500 |
| Body | 14 to 16px | relaxed | 0 | 400 |
| Eyebrow | 11px mono, uppercase | | +0.22em | 400 |
| Micro label (product) | 11px, uppercase | | +0.08em | 500 |

Rules:

- **Headlines are one colour.** No word, line or phrase in a second colour or
  a gradient.
- **Heroes and section heads are left-aligned.** Centred type is for a single
  short closing line at most.
- Display type is fluid because German and French run 15 to 25% longer.
- Numbers that are measured (prices, counts, latencies, sizes) are set in mono
  with tabular figures.
- Sentence case everywhere except the tracked mono labels.
- No emoji, anywhere. Icons do that job.

## 5. The ribbon

The ribbon is the brand's signature image: a faceted band of blue light,
rendered live with `@firecms/neat`, behind every page hero. It is the only
place colour is used as a picture rather than as a signal. Everything about it is defined in
two files: `website/src/components/NeatBackground.tsx` (the art) and
`website/src/styles/global.css`, `.hero-glow` (how much of it shows).

### 5.1 What it is

- A **ribbon** shape, **flat-shaded**, at mesh `resolution: 0.05`. The low
  resolution is what makes the facets large and angular. A register changes
  the light, never the shape.
- A procedural texture of triangles and bars, seed `478`, baked on the GPU.
- One of five named palettes (5.2), six colours each, chosen to sit with the
  primary, never the primary itself (3.4), except the home page's Origin.
- Slow: `speed: 0.22`. It drifts; it never pulses, loops visibly or reacts to
  the pointer.

### 5.2 The palettes

The ribbon has one shape and five palettes, each with a dark-ground and a
light-ground version. A page keeps its palette in both themes, and a film
picks one; nothing else may be invented for a campaign, a season or a launch.

| Palette | Dark ground, in slot order | Light ground, in slot order | Character | Used for |
|---|---|---|---|---|
| **Origin** | `#2E0EC7` `#0070F4` `#36CCD6` `#6D4AFF` `#FB5066` `#1E2B7A` | `#0070F4` `#06B6D4` `#7C3AED` `#FB5066` `#60A5FA` `#FBBF24` | the original blue ribbon: indigo, the primary, violet, broad coral | the home page only |
| **Dawn** | `#0B3FA8` `#38BDF8` `#36CCD6` `#FFC600` `#FF9A4D` `#0A2A6E` | `#36CCD6` `#7DD3FC` `#FFFFFF` `#FFC600` `#FF8A3D` `#38BDF8` (Daylight) | deep blue and navy, azure and cyan, yellow shards, broad orange | the product; any page not listed below; the preview cards |
| **Ice** | `#0A2A6E` `#164E63` `#36CCD6` `#A5F3FC` `#E0F2FE` `#0B3FA8` | `#A5F3FC` `#7DD3FC` `#FFFFFF` `#E0F2FE` `#38BDF8` `#36CCD6` | navy and deep teal under cyan, near-white shards, pale cyan facets. The brightest and coolest | security, the database and where it runs |
| **Tide** | `#082F49` `#0E7490` `#36CCD6` `#FCD34D` `#0B3FA8` `#0F3D4C` | `#67E8F9` `#2DD4BF` `#FFFFFF` `#FCD34D` `#0EA5E9` `#99F6E4` | deep sea and teal with one warm thread of amber | the tools people work in, and who they are for |
| **Graphite** | `#1F2937` `#374151` `#0E7490` `#36CCD6` `#111827` `#0B3FA8` | `#CBD5E1` `#64748B` `#FFFFFF` `#22D3EE` `#1E3A8A` `#E2E8F0` | graphite with a cyan thread; barely colour | the developer surface, the comparisons and the company |

A light version is its dark one by day: the same slot roles, with white and
sky where the dark one has navy and the deepest tones, since on porcelain a
dark broad facet reads as a hole. Dawn's is called Daylight.

**Origin is the one exception to 3.4.** It is the blue ribbon the site
carried until 2026-11-29, and it uses the primary, violet and coral. The home
page has it because Francesco asked for it back there; no other page or film
may use it.

**Slot order is a role, not a weight.** The textured ribbon gives each enabled
colour an equal share, ignores `influence`, and draws slot 4 as the smallest
shards and slot 5 as the broad facets. So a palette puts its accent in slot 4
and its widest colour in slot 5. Reordering a palette is a new palette.

Which page uses which, on the dark ground (`PAGE_PALETTES` in
`NeatBackground.tsx`, by path without the locale):

| Palette | Pages |
|---|---|
| Origin | `/` |
| Dawn | `/product`, `/ui`, `/blog` and every post, `/brand` (its switcher starts here), the 404 |
| Ice | `/security`, `/rls-check`, `/backend`, `/sdk`, `/cloud`, `/europe` |
| Tide | `/ai`, `/cms`, `/studio`, `/pricing`, `/agencies`, `/startups`, `/kit-digital`, `/contact` |
| Graphite | `/developers`, `/cli`, `/compare`, `/alternatives/*`, every `/corabase-vs-*`, `/about`, `/manifesto` |

The home page is Origin, so it never matches Product. The four top-level navigation pages never share one: Product is Dawn,
Developers Graphite, Cloud Ice, Pricing Tide. A new page gets a row there in the same commit; one with no row is Dawn.
Moving between two pages in different palettes changes the colours as the
camera travels to the new page's seat.

Rules:

- One palette in view. Two ribbons in two palettes on one screen is never
  right, and `/brand`'s specimen is the only page that switches.
- A series picks per episode, and may use all four. The 2026 films rotate:
  00 Dawn, 01 Ice, 02 Tide, 03 Graphite, 04 Dawn, and on.
- The palettes live in one place, `RIBBON_PALETTES` in `NeatBackground.tsx`.
  A page's hero takes its palette from `PAGE_PALETTES`, or from
  `data-neat-palette` on its wrapper where a page sets one (only `/brand`
  does); a film from `palette` on its spec, read through
  `pnpm -C tooling/videos neat:config`.

Not palettes, and rejected on 2026-11-29: an indigo and violet set (violet is
not a neighbour of the blue), and an all-cool set of blues alone (it read as
the primary at a distance).

### 5.3 How loud it may be

The ribbon is a picture, and a picture competes with whatever is put on it.
So its strength depends on what sits over it, and there are only two cases:

| Over the ribbon | Strength | Where |
|---|---|---|
| Nothing to read but a headline: a hero, a title card, an end card, a person speaking to camera | full: the `lit` register, the mask deciding the area | page heroes; a film's open and close, while the presenter is the picture |
| Content: cards, code, a table, a product screen, a diagram | barely there: 7% of full in a film; on a page, off (the reading copy sits on ground under the mask) | every content scene of a film; every section below a hero |

There is no middle setting. A ribbon at half strength behind a product screen
is still the brightest thing on screen and still pulls the eye off the product
(the films tried 50% on their payoff scenes and dropped it on 2026-11-29).

In a film the ribbon also keeps to its corner: it is held to the top right
(a radial mask from that corner, 52% of the width by 58% of the height), so it
never runs through the headline at the top left of the stage.

### 5.4 The register: `lit`

| | Dark ground | Light ground |
|---|---|---|
| Colour brightness | 0.85 | 1.05 |
| Colour saturation | 1.1 | 1.2 |
| Canvas opacity | 0.9 | 1 |
| Shadows / highlights | 2 / 6 | 0 / 5 |
| Clear colour | `#08090A` at alpha 0 | **`#000000` at alpha 0** |

Two rules here were learned the hard way and are not negotiable:

1. **Never dim the colour to make the art quieter.** A hue at a quarter
   brightness is a different, dirtier hue (the old hero turned coral into dried
   blood this way). Keep the colour whole and control how much shows with the
   mask and the canvas opacity.
2. **On a light ground the clear colour and the texture's void colour are
   black at alpha 0.** The canvas is premultiplied, so a light colour at alpha
   0 is added to the page and paints the whole hero white.

### 5.5 Composition

The art masses **up and to the right**. The headline starts top left, on
ground.

- **Dark ground.** The ribbon runs down behind the headline; white type reads
  on cobalt and on near-black alike. Mask, top to bottom: whole to 18% of the
  hero, half at 50%, gone by 80%. Mask, left to right (tablet and up): held at
  22% across the first fifth, whole from 68%.
- **Light ground.** The same seat and the same run behind the headline, in
  the light palette. It dissolves along a curve, never along a line: the mask
  is one ellipse hung from the top right corner (125% by 100% of the hero,
  centred at 88% / 0), whole to 30% of its radius, half at 52%, gone by 78%.
  A straight fade under a picture is a fog band with a horizon, and it looks
  cheap. The ground under it is lit from above: white at the top of the hero,
  settling to the page's porcelain by its bottom, after the calls to action,
  so the next section continues it with no seam.
- **Phones.** The ribbon is raised (up to 5 camera units on a 9:19.5 screen)
  so it sits behind the bar and the badge, and the mask is in lengths: on
  dark, whole to 9rem, half at 20rem, gone by 32rem; on light, the same
  ellipse 34rem tall.
- **Under it:** a radial of the primary blue at 20% (10% on light), centred at
  78% / 6% (on light, the cyan at 12%). It is the same light in CSS, so a browser without WebGL still gets
  a lit corner.
- **Over it:** the drafting grid (section 6), then the content.
- Reading copy, the command and the buttons always sit on ground. If body
  copy lands on the art, the mask is wrong.

### 5.6 One ribbon, many seats

Every hero shows the same ribbon from a different seat. The seat is computed
from the page's path, so a page always looks like itself, and moving between
pages is a 700ms camera move, not a cut. The home page has the fixed seat the
site was composed around. Scrolling moves the ribbon along its own travel at
0.3 of the scroll distance.

With `prefers-reduced-motion`, the art stays and the motion stops.

### 5.7 The field

The second instrument is the **field**: the same library as a smooth plane,
colours blended wide, used where the art is the picture and no type sits on
it: blog artwork, blog preview cards, the films and the console's stage. Its
palette is ultramarine `#2E0EC7`, blue, cyan, coral and a deep blue `#1B1A8A`,
unchanged, and it is the only place coral and the blues share a frame.

### 5.8 Never

- more than one ribbon in view
- a ribbon under body copy, a form, a table or a product screenshot
- a ribbon in the product UI (panel or console working screens)
- a palette that is not one of the five in 5.2, or two of them in one view
- the ribbon at more than 7% behind content in a film, or under reading copy
  on a page
- the primary blue, coral, pink, green, violet or ultramarine in the ribbon
- a still image or a CSS gradient imitating the ribbon where the real one can
  run
- bloom, chromatic aberration, wireframe or rainbow edges

## 6. Layout and grid

| | |
|---|---|
| Shell width | 72rem, on every section, so left edges agree down the page |
| Copy measures | 42rem for a section head, 38rem for a lead, 34rem for a hero sub |
| Header | 60px |
| Rails | two 1px lines at the shell's edges, ink at 7% |
| Drafting grid | twelve columns of the shell (about 96px), 1px lines, ink at 4.5%, anchored on the left rail, fading out by 95% of the hero |

Vertical rhythm is six named gaps, each a relationship, all fluid:

| Gap | Range | Between |
|---|---|---|
| `chapter` | 96 to 160px | a section and the next |
| `band` | 64 to 112px | a short band and its neighbours |
| `content` | 48 to 80px | a head block and the content it opens |
| `strip` | 40 to 72px | a caption-and-logos strip |
| `lead` | 24 to 32px | a heading and its lead |
| `label` | 20 to 24px | an eyebrow and its heading |

Space is measured against type size. When a page feels cramped, the usual
cause is display type that grew while the gaps around it did not.

**Four grounds, and the ground says what you are reading:**

| Ground | Means | Used for |
|---|---|---|
| Base | evidence | logos, the panel, customers |
| Raised | mechanism | how something works |
| Lit (the ribbon) | arrival | heroes |
| Chroma | remember this | the blue claim and the coral close, once each |

A page opens in art and closes in colour.

## 7. Surfaces and components

Product UI is built from `@corabase/ui` and nothing else. The rules that make
it recognisable:

- **Flat, hairlined, quiet.** Surfaces separate by a step of the graphite
  ladder and a hairline. Shadows are for things that float (menus, dialogs,
  popovers) and for the one marketing frame.
- **Radii:** 6px for chips, code wells and tiles; 9px for controls and menus;
  13px for cards, sheets and dialogs. Fully round only for search fields,
  switches and avatars.
- **The frame** (`.frame`, marketing): 14px radius, one hairline at ink 10%,
  a layered shadow, no gradient fill, no hover glow. A demo that draws its own
  window chrome gets no second frame.
- **Window chrome only on real terminals.** No traffic lights on file, browser
  or panel frames.
- **Buttons:** the primary is filled `#0070F4` with white text. One primary
  per view. Secondary actions are text or a neutral raised control.
- **Active navigation:** primary at 10% with primary text. Never an
  accent-filled pill.
- **Focus:** a 2px primary ring.
- **Chips:** 15 hues, tint at 10 to 26%, ink derived per background to clear
  4.6:1.

## 8. Icons

Lucide, and only Lucide. Stroke 1.5 (2 at 12px and under), colour inherited
from the text, sized to the text it sits beside: 16, 20, 24 or 28px. No filled
icons, no two-tone icons, no emoji, no illustration set.

## 9. Motion

Motion explains a change of state or a change of place. It is never ambient
decoration, with one exception: the ribbon's drift.

| | |
|---|---|
| Enter | `cubic-bezier(0.16, 1, 0.3, 1)`, 0.75s, rising 14px |
| Move between states or seats | `cubic-bezier(0.65, 0, 0.35, 1)`, 0.7s |
| Page transition | `cubic-bezier(0.4, 0, 0.2, 1)`, 0.4s |
| Product UI | colour transitions only, 150ms |
| Press | scale 0.98 |

Nothing bounces, nothing overshoots, nothing loops in the product. Every
animation has a reduced-motion state that shows its end frame.

## 10. Imagery

- **Show the product.** Real screens, real terminal output, real code. No
  stock photography, no 3D mascots, no abstract illustration, no AI-generated
  pictures.
- Screenshots sit in a frame on ground, never tilted, never in a device
  mock-up that is not the device.
- **Preview cards** are generated (`website/og/README.md`), and each is a
  still of what it previews: route cards and the GitHub social preview draw
  the ribbon, read from the site's own config; blog cards draw the field.
  Every card has the ground, the grid and rails, the lockup, a mono eyebrow with the cyan
  dot, the headline in Instrument Sans 600 in one colour.
- **Films** take their palette, type and surfaces from
  `tooling/videos/src/theme.ts` and the ribbon and field from the site's own
  config (`pnpm -C tooling/videos neat:config`), so a film cannot drift from
  the site. Each episode names one ribbon palette (5.2); the ribbon is full
  only behind the presenter and the end card, and at 7% behind every content
  scene (5.3).

## 11. Voice, in one paragraph

Plain, specific, technical. Say what the thing does and prove it; never an
adjective where a fact fits. Product names carry the prefix: Corabase Backend,
Corabase CMS, Corabase Studio, Corabase Cloud. The full rules, the naming sheet and
the banned phrases are in `website/SITE-STORY.md` §2 and `website/PRODUCT.md`.

## 12. Before it ships

1. Is it mostly graphite and type?
2. Is there exactly one blue, and at most one primary button in view?
3. Are all weights 600 or under, and every headline one colour and
   left-aligned?
4. Is every measured value in mono?
5. If there is a ribbon: is it the only one, in one of the five palettes, up
   and to the right, with the reading copy on ground? In a film, is it at 7%
   behind every content scene?
6. Is coral used once, at the close, or not at all?
7. Does it work on the light ground, on a phone, and with reduced motion?
8. Is every icon Lucide and every picture the real product?

## 13. Known drift

Closed on 2026-11-29: the wordmark face in the header and footer, the stale
hexes and token name in `SITE-STORY.md` §6, the chroma comment in
`global.css`, the docs mono face, the films' text blue, raised ground and
eyebrow dot, the console favicon badge, and the dark hairlines in
`packages/ui/DESIGN.md` and the site's dark islands (the kit's 5% / 12% is the
pair), and the preview cards, which had kept the retired smooth hero and a
drifted copy of its config.

Still open:

| Where | What it says or does | Correct |
|---|---|---|
| films `theme.ts`, `SURFACE.hairline` | 8% / 14% | deliberate: a 5% line does not survive video compression. Not drift; recorded so nobody "fixes" it |
