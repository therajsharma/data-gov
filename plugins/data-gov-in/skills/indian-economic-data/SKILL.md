---
name: indian-economic-data
description: Find and fetch Indian government data (prices, inflation, national accounts, crops, rainfall, air quality and more) from data.gov.in. Use when asked for Indian economic or official figures, or a data.gov.in dataset.
---

# Indian economic data from data.gov.in

data.gov.in hosts datasets from Indian government ministries. Each dataset has a resource ID, which is a UUID.

## Workflow

1. **Find the dataset.** Call `list_known_datasets` for verified IDs and guidance or consult the table below. Prefer `reporting_period` to the raw catalogue `period`. Otherwise call `search_datasets` with two or three plain words ("district rainfall", "wholesale onion prices"); fewer words find more. It returns resource IDs with the publisher, the period covered and the last update, and needs no API key. Prefer a dataset that covers the period asked about and was updated recently. Don't rely on an id from memory. If the MoSPI statistics server is connected, use it for official headline series such as CPI, IIP, GDP and PLFS. Use data.gov.in for everything else.
2. **Call `resource_meta` next.** It returns the title, publisher, last update date, total record count, field IDs with their types, and one sample record. Filters, field lists, grouping and sorting all need these exact field IDs. Letter case differs between datasets (`commodity` in one, `Commodity` in another). The sample record shows how values are written (spelling, units, date format), which a filter must match exactly.
3. **For statistics, call `resource_summary`.** It returns count, min, quartiles, median, max and mean of a number field, grouped by up to 3 fields, over every matching record (up to 10,000). Check `coverage` and exclusions. Partial summaries use the first retrieved rows, not a random sample. Quartiles use Type 7 (QUARTILE.INC). Example: the median onion price by state on one date is one call, not several pages of records.
4. **For the records themselves, call `resource_data`** with filters and a field list. Ask only for the fields the answer uses, and leave out the fields you filter on: they repeat the filter value on every row. Results come as `columns` plus `rows` (one array per record). A call returns at most 1000 records; if `next_offset` is present, page with it. Row order can change between calls, so separately fetched pages may overlap or miss a few rows.
5. **Cite the source.** Use the structured `citation` for the title, publisher, source URL and `resource_updated_at`. Check `publisher_source` and `registry_fields` for registry additions. Many datasets are annual and lag by a year or more.

If a result carries a `notice` (for example, that this plugin is out of date), pass it on to the user once.

If a call fails with HTTP 521 or 523, the server could not reach data.gov.in. Wait a few seconds and repeat the call. If it fails again, change it slightly, for example ask for one more record (`limit`) or list the fields in another order: these errors can stick to one exact request.

## Known resource IDs

| Topic | Resource ID | Notes |
| --- | --- | --- |
| Mandi prices today, by market and commodity | `9ef84268-d588-465a-a308-a864a43d0070` | Today's reports only (about 16,000 rows), updated through the day. Lower-case field ids: state, district, market, commodity, variety, grade, arrival_date, min_price, max_price, modal_price (₹ per quintal). |
| Mandi price history, by market, commodity and variety, 2002 to yesterday | `35985678-0d79-46b4-9ed6-6f13308a1d24` | "Variety-wise Daily Market Prices Data of Commodity" (Directorate of Marketing and Inspection), about 84 million rows. Title-case field ids: State, District, Market, Commodity, Commodity_Code, Variety, Grade, Arrival_Date, Min_Price, Max_Price, Modal_Price. Price fields are text (keyword) here: Modal_Price comes back as a string in older rows and a number in newer ones, and sorting on it is alphabetical. |
| Retail inflation (CPI-Combined), yearly, 2017-18 to 2022-23 | `352b3616-9d3d-42e5-80af-7d21a2a53fab` | Historical only: it ends at 2022-23 (April-February). For the latest month, use MoSPI. Fields: financial_year, cpi_c_inflation_ |
| National accounts (GDP, GVA and more, yearly and quarterly) | `44842dc8-955c-4bf4-bb39-75219affd568` | MoSPI, updated with each release. Fields: base_year, series, year, indicator, frequency, revision, industry, subindustry, institutional_sector, quarter, current_price, constant_price, unit. All are text: convert prices before maths, and filter on indicator, frequency and revision to get one series. |
| Air quality index, live, by monitoring station | `3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69` | CPCB, refreshed through the day. Fields: state, city, station, last_update, pollutant_id, min_value, max_value, avg_value. One row per station and pollutant; values are text, so convert them before maths. |
| Crop production by district, season and crop, 1997 to 2015 | `35be999b-0208-4354-b557-f6ca9a5355de` | Fields: state_name, district_name, crop_year, season, crop, area_, production_. Historical only. |
| Rainfall by IMD subdivision, monthly, 1901 to 2017 | `8e0bd482-4aba-4d99-9cb9-ff124f6f1c2f` | One row per subdivision and year: a column per month, plus annual and seasonal totals (mm). Historical only. Numeric fields may arrive as strings. Convert before arithmetic. |
| Pincode directory (post offices) | `5c2f62fe-5afa-4119-a499-fec9d604d5bd` | Department of Posts, about 166,000 post offices. Fields: officename, pincode, officetype, delivery, district, statename, latitude, longitude. |

## Mandi price data

- **Units.** Prices are ₹ per quintal (100 kg). Some mandis type ₹ per kg by mistake, which shows up as prices far below the usual range (onion modal prices of 0.01 to 13, for example). Leave those out, for example with `min_value` in `resource_summary`.
- **Varieties.** A commodity can cover several products. For onion, the "Small" variety (shallots) costs several times more than bulb onion; filter on `variety`, or group by it, before quoting one onion price. "Onion Green" (spring onion) is a separate commodity.
- **Market names** carry stray trailing spaces and change over time: Lasalgaon appears as "Lasalgaon" until November 2025 and as "APMC Lasalgaon " from August 2026. `resource_summary` trims spaces when grouping. A filter needs the stored name, trailing space included: if a market filter matches nothing, the note lists the stored names that share words with it.
- **Missing days.** A valid market or state with no records on a date usually just didn't report that day (holidays, for example).
- **Current mandi only.** Kerala is stored as "Keralam". Check stored values if spelling changes.
- **Historical state names.** Both "Kerala" and "Keralam" occur, even on the same date. Exact filters can miss part of the state. Check both spellings before reporting totals. Set resolve_aliases to true on a State filter for either spelling to include both. Raw records keep their spelling.
- **Long-run trends.** The history is too large to read whole. Summarize one date at a time, for example one mid-month weekday per month, with `resource_summary` filtered on Commodity and Arrival_Date. The set of reporting states changes over time (Tamil Nadu's farmer markets joined in late 2023), so compare the same states across years.

## Notes

- Filters match whole values exactly, for example `{"state": "Punjab"}`, including letter case and trailing spaces. (data.gov.in on its own matches words, so "Uttar Pradesh" would also return Madhya Pradesh; the server prevents that.) When nothing matches, the note lists stored values that share words with the one asked for.
- Dates are `dd/mm/yyyy` text in filters, for example `{"arrival_date": "07/12/2026"}`.
- Sorting: number fields sort numerically. Date sorting depends on the dataset: `Arrival_Date` in the history dataset sorts in date order, but `arrival_date` in today's dataset sorts alphabetically, which isn't date order. To get one day, filter on the date.
- Number fields often come back as strings. Convert them before doing any maths.
