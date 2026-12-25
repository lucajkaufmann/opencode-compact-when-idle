# Benchmark

How well does a model continue after its context was compacted several times?

Every run is one OpenCode session on one running server, with a context limit of 40,000 tokens. All variants see the
same messages and settings. The only difference is the plugin.

| Level | What happens | Score |
| --- | --- | --- |
| `coding` | The model builds a small shop in 8 steps and reads a long log before each. The rules come only in the first message, and one changes later. | 20 hidden checks of the code |
| `easy` | 7 decisions, 2 of them corrected, between build output. No tools. | 10 questions |
| `hard` | 40 values, 8 of them corrected, between build output. No tools. | 40 questions |

```sh
npm install
OMLX_API_KEY=... npm run bench -- --model YOUR-MODEL --level coding --runs 3
```

It works with every OpenAI-compatible server (`--url`). `--previous DIR` adds another checkout of the plugin to the
comparison. The raw results are written to `bench/results.json`.

The coding level runs code that the model wrote, in a Node process that can only read the test project.

## What it does not show

- The small context limit causes many compactions in a short time. A normal session has fewer.
- The plugin repeats user messages, and in `coding` the rules are in a user message. A project that has its rules in
  `AGENTS.md` gains less from that.
- A few runs are not many. Treat small differences as noise.
