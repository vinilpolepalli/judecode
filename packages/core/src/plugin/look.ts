export * as LookPlugin from "./look.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { readdirSync } from "node:fs"
import { Slim } from "../slim.js"

/**
 * What a model is told when it is asked to make something a person will look at: a game, a page, an app's screen.
 * On the same model, other tools' builds looked better than ours, and the difference was in the first file: they
 * planned the look before writing it (by thinking at length, or from a design section in their prompt), and ours had no
 * word about looks anywhere. Pictures were looked at by all of them and changed little, and a round of looking at
 * pictures after the build was not picked more often than this direction alone, for more money and time.
 *
 * Two lines are there for faults that emptied or spoilt the picture whatever the look: GPT-6.2 Sol declaring `top` at
 * the top of a page's script, which a browser refuses, and Sonnet's sword trails handing a slightly negative
 * interpolated value to `pow`, whose one bad pixel the game's own bloom spread into a black block.
 */
export const DIRECTION = `# How it looks

This request is for something a person will look at, and they judge it by its look before they find out whether it works. Most of the look is settled in the first file you write and seldom changes afterwards, so settle it there.

Start that file with a short comment that fixes the look: the mood in a few words, a palette of five or six colours (one dominant, one accent, a true dark and a true light), where the light comes from and how warm it is, what the main surfaces are made of, the lettering, the one thing the eye goes to first, and for a scene where the camera stands. Then build to it:

- Whole window: a game or a scene fills the window from edge to edge, with its interface laid over it. No card, frame or page around it.
- Light: one strong light with shadows, a fill of a different hue, and haze that fades the distance. Glow only on things that give off light. A night, a cave or a dungeon is still mostly mid-tones with bright, warm places in it; near-black stays in small areas.
- Focus: one large thing the eye goes to first (a sun, a gate, a tower, the hero), and the first view composed around it like a poster.
- Figures: the player, enemies and anything to collect or avoid stand out from the ground by brightness, not by hue alone (a lit rim, an outline, a pale figure on a dark floor), and are large enough to read at a glance. Nothing in front hides them.
- Surfaces: no large area in one bare colour. Draw grain, pattern, gradients, seams or wear in code (canvas textures, vertex colours, shader noise, CSS gradients), and vary repeated things in size, turn and tint.
- Depth and detail: a near, a middle and a far layer, and many small things in clusters with room between them: props, plants, lamps, signs, people, particles.
- Motion: everything alive moves a little, and every hit, pickup, landing or click is answered with a flash, a shake, particles or a sound.
- Interface and lettering: part of the design, never defaults. One display face and one text face, a few sizes with clear steps, panels in the palette. On a 1080p window the numbers a player needs are at least 20 px high and no label is under 13 px. Where a kind of lettering is asked for (pixel, serif, hand-drawn), deliver exactly that, drawn in code if no installed font has it.
- Pages: one clear idea per screen height, generous space, real words and believable numbers instead of filler, one or two simple drawings made in SVG or canvas, and the same care at phone width.
- Tables: a short value (a number, a date, a code, a status) stays on one line and is shown whole, the long text takes the spare width, and ticking or opening a row leaves every column where it was.
- Nothing broken on screen: a page's script goes in <script type="module"> or inside one function, with its handlers attached by addEventListener. At the top level of a plain script the window's own names (top, name, status, location, parent, self, length, origin, history, event) cannot be declared or quietly keep their old meaning, and then nothing runs. In a shader, clamp what goes into pow, sqrt, log, normalize and a division so that it is never negative or zero, values interpolated from the vertices included, which overshoot at an edge: one such pixel becomes a black or white block once a blur or bloom spreads it.

Make all of it in code: no image, font or model files from elsewhere unless the request names them. None of it may cost a frame rate people notice, or change what a control does.

Keep it in proportion. The comment is the whole plan: write it straight down instead of thinking the look over first, then build in one pass. Put the richness into what was asked for, and add no sections, screens or features that were not. A drawing is a dozen or two plain shapes, not long paths. The look should cost about a third more code, not twice as much.`

/** `JUDE_LOOK=off` sends what was sent before. Read by the server, so changing it takes a server restart. */
export const enabled = () =>
  Slim.enabled() && !["off", "0", "false", "no"].includes((process.env.JUDE_LOOK ?? "").trim().toLowerCase())

const MAKE =
  /\b(build|make|create|design|remaster|recreate|remake|redesign|restyle|code|develop|generate|craft|draw|prototype|mock ?up|i(?:'d| would)? (?:want|need|like)|give me|can you (?:do|put together))\b/i
const THING =
  /\b(games?|web ?sites?|web ?pages?|(?:landing|pricing|home|sign[- ]?up|log[- ]?in|about|product|contact|marketing|checkout|profile|settings|splash|title) ?page|web ?apps?|dashboards?|three\.?js|webgl|shaders?|3d|animations?|simulators?|visuali[sz]ations?|screensavers?|portfolio|(?:in|for) (?:the|a|my) (?:web |mobile )?browser|html file|index\.html|single[- ]file html|html\/(?:css|js)|user interface|mockup|slide ?deck|poster|infographic)\b/i
// A report about code that exists. Nothing is being made to be looked at, whatever it mentions.
const REPORT =
  /<issue>|\btraceback\b|\bstack ?trace\b|\bregression\b|\bfailing tests?\b|\breproduc|\bunexpected(?:ly)?\b|\bworkaround\b|\bpull request\b|\bis checked out at\b/i

// An app's screen, named by its kind: "the settings screen for ...", "a booking form", "an admin panel".
const VERBS =
  "build|make|create|design|redesign|restyle|code|develop|generate|craft|prototype|mock ?up|scaffold|sketch|set ?up|put together|whip up|spin up|lay out|(?:i|we)(?:'d| would)? (?:want|need|like)|need|want|looking for|give me|can you (?:do|put together)"
const ASK = new RegExp(`\\b(?:${VERBS})\\b`, "gi")
const KIND = /^(?:screens?|pages?|forms?|wizard|stepper|modal|dialog|drawer|inbox|calendar|ui|gui|panel|console|board|view|table|grid)$/
// Which panel, console, board or view it must be to count as a screen; a table or a grid is tested by itself.
const NAMED: Record<string, RegExp> = {
  panel: /^(?:admin|control|side|settings|details?|filter)$/,
  console: /^admin$/,
  board: /^(?:kanban|task|project|sprint|scrum)$/,
  view: /^(?:list|details?|table|grid|card|calendar|split|week|month|day|timeline|board|tree)$/,
  list: /^(?:todo|to-do|shopping|grocery|reading|watch|wish|packing|tasks?)$/,
  player: /^(?:music|video|audio|media|podcast|mp3)$/,
  store: /^(?:online|web|e-?commerce)$/,
  shop: /^(?:online|web|e-?commerce)$/,
}
const TABLE_BEFORE = /^(?:data|sortable|editable|paginated|searchable|filterable)$/
const TABLE_AFTER = /^(?:of|with|that|which|where|showing|listing|for)$/
const DATABASE = /\b(?:migrations?|schema|sql|databases?|db|postgres\w*|mysql|sqlite|prisma|alembic|orm|foreign key|columns? (?:named|called|to)|index on|join)\b/i
const NOT_A_PAGE = /^(?:man|wiki|docs?|documentation|readme|manual|help)$/
// Words between the verb and the kind that make it something else: "create a test for the settings screen".
const OTHER =
  /^(?:tests?|specs?|migrations?|index|endpoints?|routes?|api|query|queries|scripts?|functions?|hooks?|bugs?|fix|fixes|helpers?|class|classes|models?|schema|types?|validators?|utils?|fixtures?|mocks?|story|stories|storybook|docs?|readme|pr|branch|commit|issue|unit|e2e|integration|snapshots?|cypress|playwright|jest|benchmarks?|logs?|logger|logging|seeds?|seeder|factory|serializers?|components?|backend|server|cli|command|cron|jobs?|worker|webhooks?|wrapper|sdk|library|package|plugin|parser|scraper|bot|pipeline|config|dockerfile|workflow|regex|csv|pdf|email|emails|report|reports|list|plan|summary|review|diagram|document)$/
// What follows the kind when it is not the screen that is asked for: "a form validator", "a page table", "a screen recording".
const OF_CODE =
  /^(?:validators?|validation|components?|handlers?|helpers?|hooks?|schema|models?|class|tests?|specs?|utils?|serializers?|requests?|state|library|builder|parser|endpoints?|api|controller|service|reducer|store|types?|props|factory|plugin|module|recording|capture|shots?|reader|size|resolution|share|objects?|fixtures?|data|fields?|table|tables|name|load|loads|break|breaks|numbers?|count|cache|fault|faults|routes?|router|url|template|title|speed|query|queries|id|ids|generators?|engine|backend|server|bot|cli|sdk|config|map|script|utility|utilities|functions?|decorator|middleware|wrapper)$/
const THAT = /^(?:the|my|our|this|that|their|its|your)$/
// After "the settings page" the screen is asked for only if it is then said what it is of or for, or nothing follows.
const GOES_ON = /^(?:of|for|in|on|at|where|that|which|with|so|and|as|like|from)$/
// A sentence about code that is there already.
const EXISTS =
  /\b(?:existing|already|currently|codebase|repo(?:sitory)?|legacy|refactor\w*|bugs?|buggy|broken|failing|fix(?:es|ed|ing)?|upgrad\w+|bump|deprecat\w+|lint\w*|type ?check\w*|coverage|renam\w+|migrat\w+|no longer|instead of|in production|merge[sd]?|rebase|revert|debug\w*|crash\w*|slow(?:er|ly)?|faster|memory leak|flaky|race condition|typo|unused|dead code)\b/i

/** Whether a sentence asks for a thing of some kind to be made: a verb for making, then within a few words the kind. */
function asked(sentence: string, verbs: RegExp, kind: RegExp, wished = false) {
  if (EXISTS.test(sentence)) return false
  for (const verb of sentence.matchAll(verbs)) {
    // "change the default to make Django applications leak less" says what something is for and asks for nothing.
    const lead = sentence.slice(0, verb.index).toLowerCase().split(/\s+/).filter((word) => word !== "").slice(-2)
    if (wished && lead.at(-1) === "to" && !WISH.test(lead.at(-2) ?? "")) continue
    const words = sentence
      .slice(verb.index + verb[0].length)
      .split(/\s+/)
      .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase())
      .filter((word) => word !== "")
      .slice(0, 12)
    let at = ["me", "us", "up", "out"].includes(words[0] ?? "") ? 1 : 0
    if (words[at] === "to") continue
    const that = THAT.test(words[at] ?? "")
    if (that || /^(?:an?|some|one|another)$/.test(words[at] ?? "")) at++
    for (let i = at; i < Math.min(words.length, at + 7); i++) {
      const word = words[i]!
      const before = words[i - 1] ?? ""
      const after = words[i + 1] ?? ""
      if (!kind.test(word) || (word in NAMED && !NAMED[word]!.test(before))) {
        if (OTHER.test(word)) break
        continue
      }
      if (OF_CODE.test(after)) break
      if ((word === "table" || word === "grid") && (DATABASE.test(sentence) || !(TABLE_BEFORE.test(before) || TABLE_AFTER.test(after)))) continue
      if (/^pages?$/.test(word) && NOT_A_PAGE.test(before)) break
      if (that && after !== "" && !GOES_ON.test(after)) break
      return true
    }
  }
  return false
}

/** An app's screen, asked for by its kind. */
const screen = (sentence: string) => asked(sentence, ASK, KIND)

// In a folder with nothing in it a request to make an app is a request for its screens: "Build a todo app", "make a
// calculator", "a Trello clone". Not when it says that it has no screen, or names a toolkit that the direction is not for.
const NAME = "apps?|applications?|trackers?|calculators?|planners?|timers?|stopwatch|converters?|editors?|organi[sz]ers?|journal|diary|checklist|quiz|gallery|blog|forum|clones?"
const APP = new RegExp(`^(?:${NAME}|sites?|list|player|store|shop)$`)
const WISH = /^(?:want|wants|wanted|like|love|need|needs|try|trying|going|plan|planning|hope|hoping|you|me|us|help|how)$/
const WRITE = new RegExp(`\\b(?:${VERBS}|write|implement|program)\\b`, "gi")
const HEADLESS =
  /\b(?:cli|command[- ]?line|terminal|tui|n?curses|console (?:app|application|program)s?|shell|repl|headless|bots?|cron|daemon|swift ?ui|uikit|in swift|objective-c|flutter|dart|react[- ]native|android|ios|iphone|ipad|kotlin|jetpack|xamarin|maui|tkinter|py(?:qt|side)\d?|qt|gtk|wx(?:widgets|python)|winforms|wpf|winui|win32|cocoa|appkit|javafx|swing|unity|godot|unreal|pygame|(?:mobile|desktop|native) app(?:lication)?s?|(?:chrome|browser|firefox|vs ?code) extension)\b/i
// The app named and nothing asked of it: "todo app with due dates and priorities", "Calculator".
const BARE = new RegExp(
  `^(?:(?!(?:the|my|our|this|that|their|its|your|why|how|what|when|where|who|which|is|are|does|do|did|can|could|should|would|will|it|there|clones?)\\b)[\\p{L}\\p{N}'’&+.-]+\\s+){0,3}(?:${NAME})(?:\\s*$|\\s*[,:;(–—-]|\\s+(?:with|for|that|where|which|to|in|like|but|and|please|pls|plz)\\b)`,
  "iu",
)

/** Whether the request, made in a folder with nothing in it, is for an app. */
function app(text: string) {
  const head = text.slice(0, 600)
  if (HEADLESS.test(head)) return false
  // Such a request comes first: a sentence further down that speaks of making an app is about something else.
  const start = head.split(/(?<=[.!?:\n])\s+/).slice(0, 2)
  if (start.some((sentence) => asked(sentence, WRITE, APP, true))) return true
  const first = (head.split(/(?<=[.!?\n])\s+/)[0] ?? "").trim().replace(/[.!?]+$/, "")
  return BARE.test(first) && !EXISTS.test(first) && !NOT_A_SCREEN.test(head)
}

// In a folder with nothing in it there is no code to work on, so a request may name a screen without a verb for making it:
// "Password reset screen with a strength meter", "profile page: avatar upload, display name, save button".
const WHOLE =
  /\b(?:screens?|pages?|forms?|wizard|stepper|modal|dialog|drawer|inbox|calendar|ui|gui|panel|board|view|table|grid|list|queue|directory|planner|tracker|timeline|feed|profile|settings|onboarding|checkout|sign[- ]?up|log[- ]?in|history|gallery|editor|app)\b/i
const SURE = /\b(?:screens?|pages?|forms?|ui|gui|modal|dialog|wizard|inbox|calendar|board)\b/i
const PART =
  /\b(?:buttons?|dropdowns?|check ?box(?:es)?|radio|toggles?|switch(?:es)?|inputs?|text ?(?:area|box|field)|fields?|sidebar|filters?|search (?:bar|box)|cards?|tabs?|sliders?|badges?|avatars?|tooltips?|placeholders?|pagination|date ?picker|picker|progress (?:bar|indicator)|chips?|pills?|icons?|nav(?:bar| bar|igation)|menu|toolbar|thumbnails?|empty state|drag and drop|sortable|collapsible|expandable|inline edit\w*|rows?|columns?)\b/gi
const NOT_A_SCREEN =
  /\b(?:cli|command[- ]line|terminal|scripts?|functions?|api|endpoints?|backend|parser|algorithm|regex|sql|databases?|schema|migrations?|tests?|benchmarks?|daemon|cron|scraper|crawler|compiler|interpreter|stdin|stdout|pytest|jest|linter|dockerfile|makefile|workflow|repl|kwargs?|traceback|exception)\b|[`#]|\w\(\)|\w+\.(?:py|ts|js|go|rs|rb|java|ini|toml|cfg|ya?ml)\b|\w+_\w+/i

/** The same question for a folder with nothing in it, where the first words may simply name the screen and its parts. */
function named(text: string) {
  const head = text.slice(0, 600)
  const first = head.split(/(?<=[.!?\n])\s+/)[0] ?? ""
  if (EXISTS.test(first) || !WHOLE.test(first)) return false
  const parts = new Set(Array.from(head.matchAll(PART), (part) => part[0].toLowerCase())).size
  if (NOT_A_SCREEN.test(head)) return false
  return SURE.test(first) || parts > 0
}

/**
 * Whether a request asks for something to be made that a person will look at. It leans towards no: a task on code that
 * exists must get the requests it got before, so a word for making and a word for the thing have to stand in one
 * sentence near the start, and anything that reads like a report of a fault is left alone. An app's screen is seen when
 * it is asked for by its kind ("build the orders page of the admin panel"), and in a folder with nothing in it also when
 * it is only named ("profile page: avatar upload, save button"), and so is an app ("Build a todo app") unless the request
 * says it has no screen. On requests written by two models and not used for
 * tuning: 47 of 60 screens seen in an empty folder, 13 of 60 in a folder with code, and 1 of 59 tasks on a screen that
 * exists taken for a new one (23 of 59 in an empty folder, where there is no code to work on).
 */
export function seen(text: string, empty = false) {
  if (REPORT.test(text)) return false
  if (empty && (named(text) || app(text))) return true
  const head = text.slice(0, 1200)
  const sentences = head.split(/(?<=[.!?:\n])\s+/)
  return (
    sentences.some((sentence) => MAKE.test(sentence) && THING.test(sentence) && !EXISTS.test(sentence)) ||
    (MAKE.test(sentences[0] ?? "") && THING.test(head.slice(0, 400)) && !EXISTS.test(sentences[0] ?? "")) ||
    sentences.some(screen)
  )
}

const said = (message: SessionHooks["context"]["messages"][number]) =>
  message.role === "user" && message.metadata?.source === undefined
    ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
    : ""

/** A folder with nothing in it yet: only names that start with a dot, a readme or a licence. */
export function empty(directory: string) {
  try {
    return readdirSync(directory).every((name) => name.startsWith(".") || /^(?:readme|licen[cs]e)(?:\.\w+)?$/i.test(name))
  } catch {
    return false
  }
}

/** Adds the direction after the part of the prompt that is the same in every project, so that part stays cached. */
export function direct(event: Pick<SessionHooks["context"], "system" | "messages">, on = enabled(), bare = false) {
  if (!on || !event.messages.some((message) => seen(said(message), bare))) return
  const shared = event.system.findLastIndex((part) => part.metadata?.shared === true)
  event.system.splice(shared < 0 ? event.system.length : shared + 1, 0, SystemPart.make(DIRECTION))
}

export const Plugin = define({
  id: "opencode.look",
  effect: Effect.fn("LookPlugin")(function* (ctx) {
    if (!enabled()) return
    // Asked once, before the first file is written, so that every request of the work gets the same prompt.
    const bare = empty(ctx.location.directory)
    const hook = (event: SessionHooks["context"]) => Effect.sync(() => direct(event, true, bare))
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
})
