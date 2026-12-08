from typing import List, Optional

from pydantic import BaseModel


class Episode(BaseModel):
    """A numbered episode as listed by dreimetadaten.de"""

    number: int
    title: str
    release_date: str  # Original release, YYYY-MM-DD
    apple_music_id: Optional[int] = None  # Curated streaming edition
    runtime_millis: Optional[int] = None


class Album(BaseModel):
    """A released episode with its playable Apple Music edition"""

    episode: int
    collection_id: int
    collection_name: str
    artwork_url: str
    release_date: str
    apple_music_url: str
    year: int
    runtime_millis: Optional[int] = None


class CacheData(BaseModel):
    """Model for cached data structure"""

    albums: List[Album] = []
    buckets: dict = {}  # Maps 'old', 'medium', 'new', 'all' to lists of collection_ids
