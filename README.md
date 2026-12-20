# Signalbench | Ticket routing evaluation

[Open live demo](https://teaguedev.github.io/signalbench/) · [Download the demo](https://github.com/TeagueDev/signalbench/archive/refs/heads/main.zip) · Extract the ZIP and open **index.html** in your browser.

Compare routing predictions for 12 synthetic customer requests across Billing, Returns, Account and Delivery. The dashboard shows exact-match accuracy, missed routes and per-ticket comparisons. The included scores are illustrative, not measurements of a deployed model.

![Dashboard](cover.png)

## Try it

Open index.html directly. Switch between Baseline (9/12) and Candidate (11/12). Choose Failures only, then inspect T05. The model fixture sends an approved but missing refund to Returns. The reference label is Billing. Export report downloads every result from the selected run.

## Reproduce a run

Use Python 3.10 or newer. Run `python evaluate.py` for the offline fixture (10/12), then import run.json. The same data is provided in example.json. Predictions are a list of strings in cases.json order. The scorer trims surrounding whitespace in Python and compares case-sensitive labels. Use a different --out filename on subsequent runs. cases.js mirrors cases.json for offline browser use.

## Optional OpenAI adapter

In an isolated environment install the openai Python package. Provide OPENAI_API_KEY via the process environment. Run `python evaluate.py --live MODEL_ID --out run.json` with an available Responses model only if you intend to pay for twelve API requests. This sends synthetic ticket text and routing instructions. Keys stay outside the browser. No live calls are needed for the demo. The adapter has been tested using a mock only.

## Checks

Run `python -m unittest` and, with Node 24 and Edge on Windows or Chrome on Linux, `npm ci` then `npm run ci`. Small synthetic fixtures cannot establish production accuracy. Use a larger representative holdout set before making release decisions.

![Reviewing an error](detail.png)

GitHub Actions runs CI on pull requests. Automatic merging is disabled by default.
