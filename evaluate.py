"""Score synthetic ticket routing runs locally. Network access requires --live."""
import argparse
import json
from pathlib import Path

ROOT = Path(__file__).parent
CASES = json.loads((ROOT / 'cases.json').read_text())
RULES = ("Return exactly one label: Billing, Delivery, Account, Returns. "
         "Billing includes approved refunds missing on statements. "
         "Returns includes exchanges. Delivery includes shipping address changes.")


def run(predict):
    answers = [predict(ticket).strip() for ticket, *_ in CASES]
    hits = sum(a == row[1] for a, row in zip(answers, CASES))
    return answers, hits


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--live', metavar='MODEL', help='Make 12 billable API requests')
    parser.add_argument('--out', default='run.json')
    args = parser.parse_args()
    if Path(args.out).exists():
        parser.error('Output exists. Choose a new --out path before running.')
    if args.live:
        from openai import OpenAI
        api = OpenAI(max_retries=0, timeout=30)

        def predict(ticket):
            return api.responses.create(model=args.live, input=ticket, instructions=RULES,
                                        store=False, max_output_tokens=128).output_text
    else:
        # A third fixture for exercising import and regression reporting.
        demo = {r[0]: r[3] for r in CASES}
        demo[CASES[0][0]] = 'Returns'
        predict = demo.__getitem__
    answers, hits = run(predict)
    with open(args.out, 'x', encoding='utf-8') as out:
        json.dump(answers, out, indent=2)
    print(f'{hits}/{len(answers)} exact matches ({hits/len(answers):.1%})')


if __name__ == '__main__':
    main()

