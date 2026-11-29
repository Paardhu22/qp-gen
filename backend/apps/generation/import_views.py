"""Import an existing paper into the editor.

The endpoint behind the editor's "Import paper" dialog. The work is in
``services.papers.importing``; this view only collects the uploaded files,
checks the monthly limit, and translates the two failure kinds:

* an upload that cannot be imported as sent is a 400 the teacher can fix;
* a model or storage failure is a 502 and worth retrying.
"""

from __future__ import annotations

from rest_framework import status
from rest_framework.parsers import FormParser, MultiPartParser
from rest_framework.response import Response
from rest_framework.views import APIView

from services.organizations.usage_limits import UsageLimitExceeded, check_monthly_token_limit
from services.papers.importing.documents import MAX_FILE_BYTES, MAX_FILES
from services.papers.importing.errors import PaperImportError, PaperImportProviderError
from services.papers.importing.service import import_paper


class PaperImportView(APIView):
    """Read a paper — a PDF, photos of its pages, or a Word file — into questions.

    POST ``files`` (repeated, in page order). Returns the sections and questions
    for the editor to preview, with every picture already stored, and the page
    images so the teacher can re-crop one. Nothing is saved to the paper here.
    """

    parser_classes = [MultiPartParser, FormParser]

    def post(self, request):
        uploads = request.FILES.getlist("files")
        try:
            if len(uploads) > MAX_FILES:
                raise PaperImportError(f"Up to {MAX_FILES} files can be imported at once.")
            files = []
            for upload in uploads:
                # Refused before it is read into memory.
                if upload.size > MAX_FILE_BYTES:
                    raise PaperImportError(
                        f"“{upload.name}” is {upload.size / (1024 * 1024):.1f} MB. Files up to "
                        f"{MAX_FILE_BYTES // (1024 * 1024)} MB can be imported."
                    )
                files.append((upload.name or "file", upload.read()))
            try:
                check_monthly_token_limit(request.user)
            except UsageLimitExceeded as exc:
                return Response(exc.payload, status=status.HTTP_402_PAYMENT_REQUIRED)
            result = import_paper(user=request.user, files=files)
        except PaperImportError as exc:
            code = (
                status.HTTP_502_BAD_GATEWAY
                if isinstance(exc, PaperImportProviderError)
                else status.HTTP_400_BAD_REQUEST
            )
            return Response({"error": str(exc)}, status=code)
        return Response(result)
