# CLI output

Every command prints screens: strings written once with `renderStatic` (`theme.ts`, `layout.ts`,
`screens.ts`, `deploy-screens.ts`, `env-screens.ts`, `index.ts`). Help, errors, results, role
startup and spinners (`startTask`) are all screens. They load nothing beyond Bun, and they read the
same in a terminal, a CI log and an agent's command output.

Printed screens keep the terminal's own foreground for body text and use color only for status,
so they read on light and dark terminals. `colorLevel()` drops color for pipes, `NO_COLOR`, and
dumb terminals, and steps 24-bit colors down to 256 or 16 where the terminal says it must.
Piped output never wraps, so a log line stays one line.

Every screen follows the same rules:

- It opens with `▰ sixb <command>`, shows its details, and ends with the outcome. A command with
  one thing to say (`build`, `typegen`, `db migrate`) says it on one line instead.
- Bold is for the outcome and the command name. Section titles stay muted.
- Blue means live, or something to open or run: a ready dot, a URL, a command. A fix written in
  prose is led by a faint `→`, never blue.
- URLs are terminal hyperlinks where the terminal takes them (`link` in `theme.ts`).
- Content stops at about 100 columns, however wide the terminal.

## `sixb dev`

The supervisor (`lib/dev-supervisor.ts`) outlives every restart and prints its own `[SixbDev]`
lines. Each dev process inherits the terminal and prints its own screens, and tells the supervisor
over IPC (`lib/dev-messages.ts`) when it serves, so the supervisor can open the desktop window and
know whether the app reloads itself.
