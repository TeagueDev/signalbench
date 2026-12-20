import unittest
from unittest.mock import patch, Mock
from tempfile import TemporaryDirectory
from pathlib import Path
import json
import sys
import evaluate


class EvaluationTest(unittest.TestCase):
    def test_scores(self):
        for col, score in [(2, 9), (3, 11)]:
            fixture = {row[0]: row[col] for row in evaluate.CASES}
            self.assertEqual(evaluate.run(fixture.__getitem__)[1], score)

    def test_adapter_without_network(self):
        sdk = Mock()
        create = sdk.OpenAI.return_value.responses.create
        create.return_value.output_text = " Billing "
        with TemporaryDirectory() as folder, patch.dict(sys.modules, openai=sdk):
            out = Path(folder) / "result.json"
            with patch.object(sys, "argv", ["evaluate.py", "--live", "mock", "--out", str(out)]):
                evaluate.main()
            self.assertEqual(json.loads(out.read_text()), ["Billing"] * 12)
            self.assertEqual(create.call_count, 12)
            self.assertFalse(create.call_args.kwargs["store"])
