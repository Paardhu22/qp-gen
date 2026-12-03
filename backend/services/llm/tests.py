from unittest.mock import patch

from django.test import SimpleTestCase

from services.llm.openai_provider import OpenAIProvider
from services.llm.provider import LLMMessage, LLMRequest


class OpenAIProviderRequestTests(SimpleTestCase):
    @patch("services.llm.openai_provider.OpenAI")
    def test_streaming_sends_model_specific_completion_parameters(self, openai):
        provider = OpenAIProvider()
        create = openai.return_value.chat.completions.create
        create.return_value = []
        request = LLMRequest(
            model="gpt-6-luna",
            messages=[LLMMessage("user", "Write a maths question.")],
            max_output_tokens=500,
        )

        list(provider.stream_chat(request))

        kwargs = create.call_args.kwargs
        self.assertEqual(kwargs["max_completion_tokens"], 500)
        self.assertEqual(kwargs["reasoning_effort"], "none")
        self.assertNotIn("max_tokens", kwargs)
