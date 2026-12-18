# inseason-data

Daily data for the InSeason app: bivalve shellfish closure status for the Fisheries and Oceans Canada (DFO) fishing areas of the North Coast and Haida Gwaii, Vancouver Island and the Strait of Georgia.

**This is not an official source.** It's an automated summary of DFO's pages and can be wrong, late or incomplete. Before harvesting shellfish, always check the official page for your area. Eating shellfish from a closed area can cause serious illness or death.

## How it works

Every morning a GitHub Actions workflow ([update-closures.yml](.github/workflows/update-closures.yml)) runs [fetch-closures.mjs](scripts/fetch-closures.mjs). The script:

1. downloads DFO's closure page for each area, 1 to 6 and 12 to 29;
2. reads the status table on each page;
3. writes [closures.json](closures.json) and commits it.

The parser is strict. If a page's layout isn't exactly what it expects, that area is left out and listed under `errors`; the script never guesses a status. If every page fails, nothing is committed.

## closures.json

```jsonc
{
  "generatedAt": "2026-12-14T14:17:05.000Z",   // when this file was built
  "source": "...",
  "areas": {
    "17": {
      "pageUrl": "https://www.pac.dfo-mpo.gc.ca/...a-s-17-eng.html",
      "lastUpdated": "2026-12-04",              // date DFO last changed the page
      "subareas": [
        {
          "id": "17-6",
          "biotoxin": [                            // one entry, or several when DFO splits a subarea (17-6.A, 17-6.B)
            { "id": "17-6.A", "closedAll": false, "openSpecies": ["Geoduck", "Clam - Manila"] }
          ],
          "sanitary": [                            // permanent sanitary closures inside the subarea
            { "id": "17.3", "name": "Chemainus Bay to Shoal Islands" }
          ]
        }
      ]
    },
    "123": { "...": "offshore subareas, read from the area 23 page" }
  },
  "errors": { "21": "page layout not recognized: ..." }
}
```

## Running it locally

Needs Node 18 or newer. No dependencies.

```bash
node scripts/fetch-closures.mjs                       # fetch from DFO
node scripts/fetch-closures.mjs --from-dir saved/     # parse saved a-s-<N>-eng.html files
```

## Source

Fisheries and Oceans Canada, bivalve shellfish contamination pages, one per area, e.g. area 17: https://www.pac.dfo-mpo.gc.ca/fm-gp/shellfish-mollusques/contamination/a-s-17-eng.html
