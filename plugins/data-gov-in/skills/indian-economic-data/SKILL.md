---
name: indian-economic-data
description: Find and fetch Indian economic data (inflation, prices, trade, taxes, production) from data.gov.in. Use when asked for Indian economic figures or a data.gov.in dataset.
---

# Indian economic data from data.gov.in

data.gov.in hosts datasets from Indian government ministries. Each dataset has a resource ID, which is a UUID.

## Workflow

1. **Find the resource ID.** Check the table below first. Otherwise it's on the dataset's data.gov.in page and in its API link (`api.data.gov.in/resource/<id>`). Don't rely on an id from memory: confirm it with `resource_meta`. If the MoSPI statistics server is connected, use it for official headline series such as CPI, IIP, GDP and PLFS. Use data.gov.in for everything else.
2. **Call `resource_meta` first.** It returns the title, publisher, last update date, total record count and field IDs with their types. Filters, field lists, grouping and sorting all need these exact field IDs. Letter case differs between datasets (`commodity` in one, `Commodity` in another).
3. **For statistics, call `resource_summary`.** It returns count, min, quartiles, median, max and mean of a number field, grouped by up to 3 fields, over every matching record (up to 10,000). Example: the median onion price by state on one date is one call, not several pages of records.
4. **For the records themselves, call `resource_data`** with filters and a field list. Ask only for the fields the answer uses, and leave out the fields you filter on: they repeat the filter value on every row. Results come as `columns` plus `rows` (one array per record). A call returns at most 1000 records; if `next_offset` is present, page with it. Row order can change between calls, so separately fetched pages may overlap or miss a few rows.
5. **Cite the source.** Give the dataset title, publisher and `updated_date`. Many datasets are annual and lag by a year or more.

If a call fails with HTTP 521 or 523, the server could not reach data.gov.in. Wait a few seconds and repeat the call. If it fails again, change it slightly, for example ask for one more record (`limit`) or list the fields in another order: these errors can stick to one exact request.

## Known resource IDs

| Topic | Resource ID | Notes |
| --- | --- | --- |
| Mandi prices today, by market and commodity | `9ef84268-d588-465a-a308-a864a43d0070` | Today's reports only (about 16,000 rows), updated through the day. Lower-case field ids: state, district, market, commodity, variety, grade, arrival_date, min_price, max_price, modal_price (₹ per quintal). |
| Mandi price history, by market, commodity and variety, 2002 to yesterday | `35985678-0d79-46b4-9ed6-6f13308a1d24` | "Variety-wise Daily Market Prices Data of Commodity" (Directorate of Marketing and Inspection), about 84 million rows. Title-case field ids: State, District, Market, Commodity, Commodity_Code, Variety, Grade, Arrival_Date, Min_Price, Max_Price, Modal_Price. Price fields are text (keyword) here: Modal_Price comes back as a string in older rows and a number in newer ones, and sorting on it is alphabetical. |
| Retail inflation (CPI-Combined), yearly, 2017-18 to 2022-23 | `352b3616-9d3d-42e5-80af-7d21a2a53fab` | Historical only: it ends at 2022-23 (April-February). For the latest month, use MoSPI. Fields: financial_year, cpi_c_inflation_ |

## Mandi price data

- **Units.** Prices are ₹ per quintal (100 kg). Some mandis type ₹ per kg by mistake, which shows up as prices far below the usual range (onion modal prices of 0.01 to 13, for example). Leave those out, for example with `min_value` in `resource_summary`.
- **Varieties.** A commodity can cover several products. For onion, the "Small" variety (shallots) costs several times more than bulb onion; filter on `variety`, or group by it, before quoting one onion price. "Onion Green" (spring onion) is a separate commodity.
- **Market names** carry stray trailing spaces and change over time: Lasalgaon appears as "Lasalgaon" until November 2025 and as "APMC Lasalgaon " from August 2026. `resource_summary` trims spaces when grouping. A filter needs the stored name, trailing space included: if a market filter matches nothing, the note lists the stored names that share words with it.
- **State names** follow the current official spelling: Kerala is stored as "Keralam", so filter on "Keralam". A filter on "Kerala" finds nothing.
- **Missing days.** A valid market or state with no records on a date usually just didn't report that day (holidays, for example).
- **Long-run trends.** The history is too large to read whole. Summarize one date at a time, for example one mid-month weekday per month, with `resource_summary` filtered on Commodity and Arrival_Date. The set of reporting states changes over time (Tamil Nadu's farmer markets joined in late 2023), so compare the same states across years.

## Notes

- Filters match whole values exactly, for example `{"state": "Punjab"}`, including letter case and trailing spaces. (data.gov.in on its own matches words, so "Uttar Pradesh" would also return Madhya Pradesh; the server prevents that.) When nothing matches, the note lists stored values that share words with the one asked for.
- Dates are `dd/mm/yyyy` text in filters, for example `{"arrival_date": "07/12/2026"}`.
- Sorting: number fields sort numerically. Date sorting depends on the dataset: `Arrival_Date` in the history dataset sorts in date order, but `arrival_date` in today's dataset sorts alphabetically, which isn't date order. To get one day, filter on the date.
- Number fields often come back as strings. Convert them before doing any maths.
