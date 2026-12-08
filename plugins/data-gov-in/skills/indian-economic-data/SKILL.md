---
name: indian-economic-data
description: Find and fetch Indian economic data (inflation, prices, trade, taxes, production) from data.gov.in. Use when asked for Indian economic figures or a data.gov.in dataset.
---

# Indian economic data from data.gov.in

data.gov.in hosts datasets from Indian government ministries. Each dataset has a resource ID, which is a UUID.

## Workflow

1. **Find the resource ID.** It's on the dataset's data.gov.in page and in its API link (`api.data.gov.in/resource/<id>`). If the MoSPI statistics server is connected, use it for official headline series such as CPI, IIP, GDP and PLFS. Use data.gov.in for everything else.
2. **Call `resource_meta` first.** It returns the title, publisher, last update date, total record count and field IDs. Filters, field lists and sorting all need these exact field IDs, which are often abbreviations like `cpi_c_inflation_`.
3. **Call `resource_data`** with filters, a field list and sorting to fetch only what you need. Always pass `fields`: a full page with every field can be too large to read in one go. A call returns at most 1000 records. If `total` is larger than that, page through with `offset`.
4. **Cite the source.** Give the dataset title, publisher and `updated_date`. Many datasets are annual and lag by a year or more.

## Known resource IDs

| Topic | Resource ID | Notes |
| --- | --- | --- |
| Daily mandi prices by market and commodity | `9ef84268-d588-465a-a308-a864a43d0070` | Updated daily. Fields: state, district, market, commodity, variety, grade, arrival_date, min_price, max_price, modal_price (₹ per quintal). |
| Retail inflation (CPI-Combined), yearly, 2017-18 to 2022-23 | `352b3616-9d3d-42e5-80af-7d21a2a53fab` | Historical only: it ends at 2022-23 (April-February). For the latest month, use MoSPI. Fields: financial_year, cpi_c_inflation_ |

## Notes

- Filters match exact values, for example `{"state": "Punjab"}`. Use values as they appear in the records. Some datasets also match other letter cases, but don't rely on it.
- Sort by number fields such as `modal_price`. Text fields sort alphabetically, and dates such as `arrival_date` are text in `dd/mm/yyyy` form, so sorting them doesn't give date order. To get one day's prices, filter on the date instead, for example `{"arrival_date": "07/12/2026"}`.
- Number fields often come back as strings. Convert them before doing any maths.
