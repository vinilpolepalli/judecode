import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { SystemPart } from "@opencode/ai/effect"
import { LookPlugin } from "@opencode/core/plugin/look"

const ISSUE = (statement: string) =>
  `<issue>\n${statement}\n</issue>\n\nThe repository django/django is checked out at /testbed, where its Python environment is installed. Resolve the issue above by\nediting the repository's source files. Do not modify the existing tests.\n`

test("a request to make something that is looked at is seen", () => {
  for (const text of [
    "Build me an old-school arcade space shooter for the browser. Rows of pixel aliens march from side to side.",
    "Make a landing page for a small neighborhood bakery and give it a nice name.",
    "I run three coffee shops called Harbor, Station and Park, and I want a sales dashboard I can open in the browser.",
    "Create a single-file HTML/JS 3D game (Three.js) that can be played directly in the browser.",
    "build this in three.js, read SPEC.md and follow it exactly, especially section 9.",
    'Remaster the classic "tap-to-flap" game as a 3D game playable in a mobile browser.',
    "Can you build a pomodoro timer web app with React and Tailwind?",
    "create a pricing page for my SaaS in Next.js",
    "Make a tetris game in pygame",
  ])
    expect([text, LookPlugin.seen(text)]).toEqual([text, true])
})

test("work on code that exists is not, whatever it mentions", () => {
  for (const text of [
    "Fix the failing test in parser.test.ts",
    "Refactor the auth module to use async/await and make the tests pass",
    "The dashboard query is slow. Create an index on orders(created_at) and check the query plan.",
    "The game server crashes when two players join at once, find out why",
    "Bump three.js to r160 and fix the type errors",
    "Create a migration that adds a `pages` table",
    "build the docker image and push it",
    "Our web app's login endpoint returns 500 for emails with a plus sign. Fix it.",
    "explain how the rendering pipeline in this three.js project works",
    ISSUE("Make the admin dashboard page render a 3D game in the browser"),
    ISSUE("inheritance-diagram 404 links with SVG\nI have created some SVG inheritance diagrams for a web page."),
    "[Bug]: Error while creating inset axes. Unable to create the inset axes in a plot. Code for reproduction below. I want a 3D plot.",
    "",
  ])
    expect([text, LookPlugin.seen(text)]).toEqual([text, false])
})

type Said = string | { text: string; source: string }
const context = (...texts: Said[]) => ({
  system: [
    SystemPart.make("Agent prompt"),
    SystemPart.make("Your model"),
    { ...SystemPart.make("Programs"), metadata: { shared: true } },
    SystemPart.make("This project"),
  ],
  messages: texts.map((item) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text: typeof item === "string" ? item : item.text }],
    ...(typeof item === "string" ? {} : { metadata: { source: item.source } }),
  })),
})
const direct = (on: boolean, ...texts: Said[]) => {
  const event = context(...texts)
  LookPlugin.direct(event as unknown as Parameters<typeof LookPlugin.direct>[0], on)
  return event.system.map((part) => part.text)
}
const untouched = ["Agent prompt", "Your model", "Programs", "This project"]

test("the direction follows the part of the prompt that every project shares", () => {
  expect(direct(true, "Make me a 3D solar system I can look around in, in the browser.")).toEqual([
    "Agent prompt",
    "Your model",
    "Programs",
    LookPlugin.DIRECTION,
    "This project",
  ])
  expect(direct(true, "Fix the parser", "Now build a small game around it")).toContain(LookPlugin.DIRECTION)
})

test("a task without a screen gets the prompt it got before", () => {
  expect(direct(true, "Fix the failing test in parser.test.ts")).toEqual(untouched)
  expect(direct(true, ISSUE("Build a landing page for the docs"))).toEqual(untouched)
  expect(direct(false, "Make a landing page for a bakery")).toEqual(untouched)
  // What the harness sends is not the person asking.
  expect(direct(true, { text: "Play it to the end. Make the game look finished.", source: "last-check" })).toEqual(untouched)
})

test("JUDE_LOOK=off, or the slim prompt switched off, sends what was sent before", () => {
  const before = { look: process.env.JUDE_LOOK, slim: process.env.JUDE_SLIM }
  const set = (name: string, value: string | undefined) =>
    value === undefined ? delete process.env[name] : (process.env[name] = value)
  try {
    set("JUDE_SLIM", undefined)
    set("JUDE_LOOK", undefined)
    expect(LookPlugin.enabled()).toBe(true)
    for (const value of ["off", "0", "false", " OFF "]) {
      set("JUDE_LOOK", value)
      expect([value, LookPlugin.enabled()]).toEqual([value, false])
    }
    set("JUDE_LOOK", undefined)
    set("JUDE_SLIM", "off")
    expect(LookPlugin.enabled()).toBe(false)
  } finally {
    set("JUDE_LOOK", before.look)
    set("JUDE_SLIM", before.slim)
  }
})

const SCREENS = [
  "I need the settings screen for a small team's project-tracking app called Trellis. It has four sections: Profile (name, email, time zone, a photo with a button to change it), Notifications (switches for email and push, each for mentions, due dates and a weekly summary), Team (six made-up members with their role, a way to change a role, remove someone, and invite a new person by email), and Plan and billing (the current plan, seats used out of seats paid for, the next invoice with its date and amount, the card on file). When I change anything, a bar should appear with Save and Discard, and an email address that isn't one should be flagged. Light, clean and good-looking. This is a new project and the folder is empty. Tell me how to open it in the browser.",
  "Build the orders page of the admin panel for Fernhouse, an online plant shop. Make up about 60 believable orders with order number, customer, what they bought, total, whether it's paid, whether it's shipped, and the date. I want to search by customer or order number, filter by paid and shipped, sort by clicking a column heading, and see 15 orders a page. I want to tick several orders and mark them as shipped in one go. Clicking an order opens a panel at the side with its details and a short history of what happened to it. Down the left, the admin's menu: Dashboard, Orders, Products, Customers, Settings; only Orders has to work. Make it look like a product people pay for. This is a new project and the folder is empty. Tell me how to open it in the browser.",
  "Make the 'New booking' form of the staff app at Pinewood Kennels, a dog boarding kennel. It asks for the owner (name, phone, email), the dog (name, breed, weight, whether vaccinations are up to date, notes), the stay (drop-off and pick-up date, with the number of nights worked out), the kennel size (small, medium or large, each with a price a night) and extras (a bath, an extra daily walk, giving medication, each with a price). A summary beside the form adds up the cost as I fill it in. When I press Save, anything required that's missing or wrong gets a message beside its field, and a booking that's fine shows a confirmation with a booking number. Friendly and good-looking. This is a new project and the folder is empty. Tell me how to open it in the browser."
]

test("an app's screen is seen when it is asked for by its kind", () => {
  for (const text of [
    ...SCREENS,
    "Build a booking form for a hair salon.",
    "need a login screen for my app",
    "We need an admin panel to manage users",
    "Make me a kanban board for my team",
    "I need a data table with sorting and filters for invoices",
  ])
    expect([text.slice(0, 60), LookPlugin.seen(text)]).toEqual([text.slice(0, 60), true])
})

test("work on a screen that exists is not", () => {
  for (const text of [
    "Create a test for the settings screen",
    "Make the settings page load faster",
    "Can you make the orders table sortable?",
    "Create a migration that adds a pages table",
    "I want the booking form to validate dates",
    "Create a form validator function",
    "Implement pagination for the orders table",
    "Make a list of the failing tests",
    "Create a view for the orders table",
    "Create an interface for the UserRepository",
    "Set up CI for the dashboard",
    "Right now, when you want to iter into all the pages of a Paginator object you to use the page_range function.",
    "The signup form lets users submit with an empty email if they hit enter fast. Can you find out why?",
    "Stop the admin page from jumping back to page one every time I approve an item.",
  ])
    expect([text, LookPlugin.seen(text)]).toEqual([text, false])
})

test("in a folder with nothing in it a screen may be named without a verb, and code is still left alone", () => {
  for (const text of [
    "profile page: avatar upload, display name, short bio, social links, save button",
    "Password reset screen with new password and confirm fields, a live strength meter, and a checklist of requirements.",
    "inventory table w/ low stock rows highlighted red, inline editing for the quantity column",
  ]) {
    expect([text, LookPlugin.seen(text, true)]).toEqual([text, true])
    expect([text, LookPlugin.seen(text)]).toEqual([text, false])
  }
  for (const text of [
    "Write a CLI that prints a table of the files in a folder",
    "# `nox --verbose` does not log the command that creates the virtual environment",
    ISSUE("Make the admin dashboard page render a 3D game in the browser"),
    "Fix the failing test in parser.test.ts",
  ])
    expect([text, LookPlugin.seen(text, true)]).toEqual([text, false])
  expect(direct(true, SCREENS[0]!)).toContain(LookPlugin.DIRECTION)
})

test("in a folder with nothing in it a request to make an app is seen, unless it says it has no screen", () => {
  for (const text of [
    "Build a todo app",
    "make a calculator",
    "Build me a habit tracker",
    "Can you build a Trello clone?",
    "Make a meal planner for the week",
    "todo app with due dates and priorities",
    "I want to build a budgeting app",
  ]) {
    expect([text, LookPlugin.seen(text, true)]).toEqual([text, true])
    expect([text, LookPlugin.seen(text)]).toEqual([text, false])
  }
  for (const text of [
    "Build a CLI todo app",
    "Make a REST API for a todo app",
    "Write a script that renames all the photos in a folder by date",
    "Create a Discord bot that tracks our habits",
    "Build a habit tracker for the terminal",
    "Build a todo app in SwiftUI",
    "Build a desktop notes app with Tkinter",
    "Build a todo app. It should run in the terminal.",
    "Todo app loses items after refresh",
    "I propose we change the default to make Django applications leak less information to third party sites.",
  ])
    expect([text, LookPlugin.seen(text, true)]).toEqual([text, false])
})

test("a folder is empty when it holds only dot names, a readme or a licence", () => {
  const made = mkdtempSync(path.join(tmpdir(), "look-"))
  expect(LookPlugin.empty(made)).toBe(true)
  writeFileSync(path.join(made, ".gitignore"), "")
  writeFileSync(path.join(made, "README.md"), "")
  expect(LookPlugin.empty(made)).toBe(true)
  writeFileSync(path.join(made, "main.py"), "")
  expect(LookPlugin.empty(made)).toBe(false)
  expect(LookPlugin.empty(path.join(made, "missing"))).toBe(false)
})
