import asyncio
from typing import Any

import httpx

ARTIST_ID = 201306317  # "Die drei ???"
LOOKUP_BATCH = 100


class iTunesClient:
    """Client for the public iTunes lookup API (German storefront)"""

    def __init__(self, timeout: int = 10, retries: int = 3):
        self.base_url = "https://itunes.apple.com"
        self.country = "DE"
        self.retries = retries
        self.client = httpx.AsyncClient(timeout=timeout)

    async def close(self):
        await self.client.aclose()

    async def _lookup(self, params: dict[str, Any]) -> list[dict[str, Any]]:
        """GET /lookup with retries on rate limits and network errors"""
        params = {**params, "country": self.country}
        for attempt in range(self.retries):
            try:
                response = await self.client.get(
                    f"{self.base_url}/lookup", params=params
                )
            except httpx.RequestError:
                if attempt == self.retries - 1:
                    raise
                await asyncio.sleep(2**attempt)
                continue
            if response.status_code in {403, 429} and attempt < self.retries - 1:
                await asyncio.sleep(5 * (attempt + 1))
                continue
            response.raise_for_status()
            return response.json()["results"]
        raise RuntimeError("unreachable")

    async def lookup_albums(
        self, collection_ids: list[int]
    ) -> dict[int, dict[str, Any]]:
        """Resolve album ids in batches; ids Apple no longer lists are absent"""
        albums: dict[int, dict[str, Any]] = {}
        for start in range(0, len(collection_ids), LOOKUP_BATCH):
            batch = collection_ids[start : start + LOOKUP_BATCH]
            for result in await self._lookup({"id": ",".join(map(str, batch))}):
                if result.get("wrapperType") == "collection":
                    albums[result["collectionId"]] = result
        return albums

    async def recent_artist_albums(self) -> list[dict[str, Any]]:
        """The artist's 200 newest albums, to catch releases the episode list lacks"""
        results = await self._lookup(
            {"id": ARTIST_ID, "entity": "album", "sort": "recent", "limit": 200}
        )
        return [r for r in results if r.get("wrapperType") == "collection"]
