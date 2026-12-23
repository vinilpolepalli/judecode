# Security

## Threat model

Jude Code is a coding agent that runs on your machine. Like OpenCode, which it is forked from, it does **not**
sandbox the agent: the permission prompts help you see what the agent does (shell commands, file writes, web
access), but they are not a security boundary. If you need isolation, run it in a container or a VM.

Jude Code keeps its call log, datasets and models in `~/.jude-code`, on your machine. It redacts keys, tokens and
passwords before writing the log, and never stores the contents of credential files it sees (see
`packages/jude/CLAUDE_CODE.md`). Treat `~/.jude-code` as sensitive anyway: it can hold your prompts and code.

Out of scope: anything a prompt or a tool you approved can do on your own machine, and issues in model providers.

## Reporting

Report a vulnerability through GitHub's private advisory form for this repository
(Security > Report a vulnerability). Please do not open a public issue for it. This is an alpha maintained by a
small team; expect an acknowledgement within a week.

Issues in code inherited unchanged from OpenCode can also be reported upstream: https://github.com/anomalyco/opencode/security
