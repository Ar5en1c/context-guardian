# Contributing to Context Guardian

First off, thank you for considering contributing to Context Guardian! It's people like you that make the open-source community such an incredible place to learn, inspire, and create.

Context Guardian is a structural MCP proxy and retrieval layer for autonomous coding agents. Because we sit directly in the middle of agent-to-cloud communications, stability, performance, and API cost accuracy are paramount.

## Code of Conduct
By participating in this project, you are expected to uphold a welcoming, inclusive, and professional environment. 

## How Can I Contribute?

### Reporting Bugs
Before creating bug reports, please check the existing issues. When you create a bug report, use the provided `bug_report.md` template. Please include:
- Your OS and Node environment.
- The specific agent you were using (Claude Code, Cursor, Droid, etc.).
- Whether you were using **Proxy Mode** or **MCP Mode**.
- Proxy/Server logs if applicable.

### Suggesting Enhancements
Enhancement suggestions are highly encouraged, especially around new MCP tools or better context compression algorithms. Use the `feature_request.md` template.

### Pull Requests
1. **Fork the repo** and create your branch from `main`.
2. **Install dependencies:** `npm install`
3. **Run the development server:** `npm run dev`
4. **Testing:** This is an infrastructure tool. **All PRs must include tests or prove existing tests pass.** Run tests with `npm run test`.
5. **Code Quality:** Ensure your code is thoroughly documented. Run `npm run lint` before committing.
6. **Description:** Use the PR template to describe exactly what your code does. If it affects token routing or costs, provide benchmark data.

## Local Development Setup

To test the proxy locally without compiling:
```bash
# Start proxy in dev mode
npx tsx src/cli.ts start

# Start MCP server in dev mode
npx tsx src/cli.ts mcp
```

## Running Benchmarks
If your PR modifies the retrieval system, prompt structure, or chunking algorithm, please run the OSS benchmarks and include the output in your PR:
```bash
npm run bench:oss:quick
```

We look forward to reviewing your PRs!
