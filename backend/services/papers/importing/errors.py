"""The two ways an import fails, which the view turns into different statuses."""


class PaperImportError(Exception):
    """The upload cannot be imported as sent. The teacher can fix it; the
    message is fit for a toast."""


class PaperImportProviderError(PaperImportError):
    """The upload was fine but the model or storage failed. Trying again may work."""
