# opencode-compact-when-idle

[![test](https://github.com/lucajkaufmann/opencode-compact-when-idle/actions/workflows/test.yml/badge.svg)](https://github.com/lucajkaufmann/opencode-compact-when-idle/actions/workflows/test.yml)

OpenCode V2 plugin that helps a coding session continue after the context was compacted. Made for local models, and
modelled on what Claude Code keeps after a compaction. It is not affiliated with Anthropic or OpenCode.

After each compaction it puts back what a summary usually loses, without an extra model request:

- your messages, word for word: always the first one, then the newest that fit
- the content of the files used last, as they are on disk
- the skills that were loaded
- the Git status

It also adds rules to OpenCode's own summary, for example to keep every decision with its reason. And it asks for a
compaction at a fixed prompt size (128k tokens by default), also in the middle of a long tool run.

If you only want earlier compaction, you don't need a plugin. Set `compaction.buffer` in your OpenCode config.

## Install

```sh
opencode plugin add github:lucajkaufmann/opencode-compact-when-idle
```

Tested with OpenCode 2.5.1. To change the default, use the long form in `opencode.json`:

```json
{
  "plugins": [
    { "package": "github:lucajkaufmann/opencode-compact-when-idle", "options": { "thresholdTokens": 90000 } }
  ]
}
```

| Option | Default | |
| --- | --- | --- |
| `thresholdTokens` | `128000` | Prompt size that triggers a compaction |

### Your own rules

Add a section to your `AGENTS.md`, and every summary follows it:

```md
## Compact Instructions
Always keep the list of API endpoints and open bugs.
```

## How it works

The restored text goes in front of the summary, so your newest message stays last. It is built once per compaction and
then stays the same, because a local server reuses its prompt cache only while the start of the prompt does not change.

It is limited to about 8,000 tokens of files, 2,000 tokens of messages and 10,000 tokens of skills. A long file comes
back only with the lines that were read last, or just with its name.

If a compaction fails, the plugin waits ten replies before it asks again. If the context is full again right after three
compactions in a row, it stops asking, and only OpenCode's own limit applies.

## Benchmark

A model builds a small shop in 8 steps while its context is compacted about 4 times. The rules are only in the first
message, and one changes later. 20 hidden checks grade the code. Five sessions each, Qwen4 35B (Q4_K_M), OpenCode 2.5.1,
M5 Pro with 64 GB, context limited to 40,000 tokens.

| | Checks passed | File reads per session | Time per session |
| --- | --- | --- | --- |
| OpenCode only | 97 of 100 | 23.0 | 260 s |
| Version 1.0 | 100 of 100 | 19.6 | 217 s |
| Version 1.1 | 100 of 100 | 12.6 | 135 s |

Five sessions are few, so the difference in checks can be chance. Version 1.1 was measured a few hours after the other
two. An earlier draft of 1.1 broke off in one of five sessions, because the summary reached the output limit; the
summary rules now ask for at most 80 lines. How to run it: [bench/README.md](bench/README.md).

## Limits

- What it remembers is kept in memory. After a restart of OpenCode it starts collecting again.
- It uses the `experimental.idle` hook, which can change between OpenCode versions.
- Files that were only used in the shell are not restored.

## Development

```sh
npm install
npm test
```

## License

[MIT](LICENSE)
