# opencode-compact-when-idle

OpenCode V2 plugin for long sessions with local models.

I run a 35B model on my Mac. With a 262k context, sessions got slow long before OpenCode compacted them, and after a
compaction the model sometimes forgot why we had decided something. This plugin does two things about that:

- It asks for a compaction at a fixed prompt size (128k tokens by default), also in the middle of a long tool run.
- Before each compaction the model updates a short checkpoint: goal, decisions with reasons, open questions, next step
  and files. The checkpoint goes into the system prompt afterwards.

If you only want earlier compaction, you don't need a plugin. Set `compaction.buffer` in your OpenCode config.

## Install

```sh
git clone https://github.com/lucajkaufmann/opencode-compact-when-idle ~/.config/opencode/plugins/compact-when-idle
cd ~/.config/opencode/plugins/compact-when-idle && npm install --omit=dev
```

OpenCode loads everything in `~/.config/opencode/plugins/` by itself. Tested with OpenCode 2.5.1 and 2.6.7.

To change the defaults, clone it somewhere else and add it to `opencode.json`:

```json
{
  "plugins": [
    { "package": "/path/to/opencode-compact-when-idle", "options": { "thresholdTokens": 90000 } }
  ]
}
```

| Option | Default | |
| --- | --- | --- |
| `thresholdTokens` | `128000` | Prompt size that triggers a compaction |
| `maxAgeHours` | `720` | Older checkpoints are archived instead of loaded |

## How it works

Checkpoints are stored per session in `~/.local/share/opencode/checkpoints/sessions/`, never in your project. The
previous version is kept as `.prev`.

Local servers reuse their prompt cache only while the start of the prompt stays the same. So the checkpoint text in the
system prompt changes only when a compaction has finished, and the checkpoint request is appended to the running session
instead of sending the conversation again.

A checkpoint that is cut off or missing sections is thrown away and the old one stays. If a compaction fails, the
plugin waits ten replies before it asks again.

## Limits

- Writing the checkpoint is one extra model request per compaction.
- It uses the experimental `experimental.idle` hook and `experimental.generate`, which can change between OpenCode
  versions.
- Checkpoints are written in English.

## Development

```sh
npm install
npm test
```

## License

[MIT](LICENSE)
