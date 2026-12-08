import httpx

from models import Episode

SERIES_URL = "https://dreimetadaten.de/data/Serie.json"


async def fetch_series(client: httpx.AsyncClient) -> list[Episode]:
    """Fetch the numbered episode list (CC BY 4.0, attribution: dreimetadaten.de)"""
    response = await client.get(SERIES_URL, timeout=30)
    response.raise_for_status()
    episodes = []
    for entry in response.json()["serie"]:
        apple_id = entry.get("ids", {}).get("appleMusic")
        episodes.append(
            Episode(
                number=entry["nummer"],
                title=entry["titel"],
                release_date=entry["veröffentlichungsdatum"],
                apple_music_id=int(apple_id) if apple_id else None,
                runtime_millis=entry.get("gesamtdauer"),
            )
        )
    return episodes
