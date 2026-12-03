"""The default image model must be one OpenAI still serves."""

from django.conf import settings
from django.test import SimpleTestCase

from services.organizations.usage_pricing import rate_for


class ImageModelDefaultTests(SimpleTestCase):
    def test_default_is_not_the_retired_model(self):
        # gpt-image-1 was shut down on 2026-10-23; every request failed.
        self.assertNotEqual(settings.OPENAI_IMAGE_MODEL, "gpt-image-1")

    def test_default_has_its_own_price(self):
        self.assertEqual(rate_for("gpt-image-2.6-flare"), (5.00, 30.00))
