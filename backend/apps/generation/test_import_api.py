"""The paper-import endpoint: auth, multipart files, the monthly limit, failure kinds."""

from __future__ import annotations

from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.generation import import_views as V
from services.organizations.usage_limits import UsageLimitExceeded
from services.papers.importing.errors import PaperImportError, PaperImportProviderError

URL = "/api/generation/import-paper"


def upload(name="paper.pdf", data=b"%PDF-1.4 test", content_type="application/pdf"):
    return SimpleUploadedFile(name, data, content_type=content_type)


class PaperImportApiTests(TestCase):
    def setUp(self):
        self.user = User.objects.create(email="import@example.com", name="Importer", status="approved")
        self.client = APIClient()
        self.client.force_authenticate(user=self.user)
        limit = patch.object(V, "check_monthly_token_limit")
        self.limit = limit.start()
        self.addCleanup(limit.stop)

    def test_files_reach_the_service_in_the_order_sent(self):
        with patch.object(V, "import_paper", return_value={"sections": []}) as service:
            response = self.client.post(
                URL, {"files": [upload("p1.jpg", b"one"), upload("p2.jpg", b"two")]}, format="multipart"
            )
        self.assertEqual(response.status_code, 200)
        files = service.call_args.kwargs["files"]
        self.assertEqual(files, [("p1.jpg", b"one"), ("p2.jpg", b"two")])
        self.assertEqual(service.call_args.kwargs["user"], self.user)

    def test_an_upload_the_teacher_can_fix_is_a_400(self):
        with patch.object(V, "import_paper", side_effect=PaperImportError("That is not a paper.")):
            response = self.client.post(URL, {"files": [upload()]}, format="multipart")
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["error"], "That is not a paper.")

    def test_a_model_failure_is_a_502(self):
        with patch.object(V, "import_paper", side_effect=PaperImportProviderError("Try again.")):
            response = self.client.post(URL, {"files": [upload()]}, format="multipart")
        self.assertEqual(response.status_code, 502)

    def test_a_file_over_the_limit_is_refused_before_it_is_read(self):
        with patch.object(V, "MAX_FILE_BYTES", 4), patch.object(V, "import_paper") as service:
            response = self.client.post(URL, {"files": [upload(data=b"%PDF-1.4")]}, format="multipart")
        self.assertEqual(response.status_code, 400)
        service.assert_not_called()

    def test_the_monthly_limit_is_enforced(self):
        self.limit.side_effect = UsageLimitExceeded(
            organization_id="o1", organization_name="School", limit=1000, used=1000
        )
        with patch.object(V, "import_paper") as service:
            response = self.client.post(URL, {"files": [upload()]}, format="multipart")
        self.assertEqual(response.status_code, 402)
        service.assert_not_called()

    def test_anonymous_requests_are_refused(self):
        response = APIClient().post(URL, {"files": [upload()]}, format="multipart")
        self.assertIn(response.status_code, (401, 403))
