# Prices

A price file is a weekly copy of AWS public On-Demand prices selected by LedgerMath rules, preserving each AWS record verbatim. This page explains which prices LedgerMath stores, how tiers and units work, how to cite a price, and what LedgerMath omits.

## What a price file is

Each UTC day has at most one price file, named by the date its fetch started (`fetched_at`). For example, `https://api.ledgermath.com/v1/prices/2026-11-26.json` holds the prices fetched on 2026-11-26.

- The fetch runs weekly on Sunday at 03:17 and 15:17 UTC. If Sunday's file already exists, the second run adds nothing.
- Most days have no price file, and manual runs can add a file on other days.
- LedgerMath adds each price file once and never edits it.
- Each file stores AWS product and On-Demand term objects parsed from AWS Price List files. Only whitespace between JSON tokens changes. LedgerMath never converts or rounds any number.
- For each AWS offer file it reads, the price file records the versioned URL, file version, publication date, byte size, and SHA-256 hash. You can download every source again while AWS still serves it. Rebuilding the price file requires those sources, the rule set, the measured inputs, and the recorded fetch time.

## Where the files are

Every price file lives at `https://api.ledgermath.com/v1/prices/<yyyy-mm-dd>.json`, served byte for byte as LedgerMath stores it.

- The table of contents (`https://api.ledgermath.com/v1/index.json`) lists all files under `prices.files`, oldest first, and the latest under `prices.newest`.
- Each entry gives the file `date`, citation `path` (`prices/<yyyy>/<mm>/<dd>/aws.json`), and `url`.
- The citation `path` is a logical name, not an HTTP endpoint. Requesting that path from the API returns 404.
- Always fetch the `url` listed beside `path`. For example, `prices/2026/11/26/aws.json` maps to `https://api.ledgermath.com/v1/prices/2026-11-26.json`.
- The earliest price file is `2026-11-11`.
- Each file follows the `ledgermath.prices/1` schema at `https://api.ledgermath.com/v1/schemas/prices.schema.json`. See the [price file reference](/docs/api/prices) for every field.

## What a file holds

| Field | Description |
|---|---|
| `fetched_at` | UTC timestamp when the fetch started, to the millisecond. Its date names the file. |
| `measured` | The primary `region`, sorted `instance_types`, and (since rule set version 3) `remote_regions` from the schedule at build time. |
| `rules` | The rule set that selected the records, identified by `name` (`ledgermath.aws-price-rules`) and `version` (currently `3`). |
| `sources` | One entry per `(offer, Region)` AWS offer file read, with `offer_code`, `url`, `version`, `publication_date`, `bytes`, `sha256`, `header`, `selections`, `products`, and `terms.OnDemand`. |
| `sources[].selections` | Each rule, its plain-text `selects` summary, and the `skus` it matched. |

The `header` object inside each source includes every top-level member from the AWS offer file except `products` and `terms`, including any AWS disclaimer.

## Which prices LedgerMath keeps

Rule set version 3 (current since 2026-12-07) selects records across 14 rules and three AWS offers (`AmazonEC2`, `AmazonS3`, and `AWSDataTransfer`). Each file summarizes every rule in `selections[].selects`, though some rules check extra constraints (such as confirming the location is an AWS Region). Follow the `skus` array on a selection to find the prices that rule kept.

| Rule | Offer | Scope | Selection criteria | Expected count |
|---|---|---|---|---|
| `ec2-instance-on-demand-linux` | `AmazonEC2` | Primary + `measured.remote_regions` (7 Regions) | Each measured instance type: Linux, shared tenancy, no pre-installed software, no license, not a capacity reservation | one per instance type per Region |
| `ebs-gp3-storage` | `AmazonEC2` | `measured.region` | Single-AZ EBS gp3 volume storage | one |
| `ebs-gp3-iops` | `AmazonEC2` | `measured.region` | Single-AZ EBS gp3 provisioned IOPS | one |
| `ebs-gp3-throughput` | `AmazonEC2` | `measured.region` | Single-AZ EBS gp3 provisioned throughput | one |
| `ebs-io2-storage` | `AmazonEC2` | `measured.region` | Single-AZ EBS io2 volume storage | one |
| `ebs-io2-iops` | `AmazonEC2` | `measured.region` | Single-AZ EBS io2 provisioned IOPS across three tiers (up to 32,000, 32,001–64,000, and over 64,000 IOPS) | one per tier (3) |
| `s3-standard-storage` | `AmazonS3` | `measured.region` | S3 Standard storage | one |
| `s3-standard-requests` | `AmazonS3` | `measured.region` | S3 Standard requests: Tier1 (PUT, COPY, POST, LIST) and Tier2 (GET and all others) | one of each (2) |
| `s3-express-storage` | `AmazonS3` | `measured.region` | S3 Express One Zone storage | one |
| `s3-express-requests` | `AmazonS3` | `measured.region` | S3 Express One Zone requests: Tier1 and Tier2 | one of each (2) |
| `s3-express-data-access` | `AmazonS3` | `measured.region` | S3 Express One Zone per-GB upload and retrieval | one of each (2) |
| `data-transfer-out-to-internet` | `AWSDataTransfer` | `measured.region` | Data transfer out of the Region to the internet | one |
| `data-transfer-out-to-internet-global-free-tier` | `AWSDataTransfer` | Global | Global free tier for data transfer out to the internet | one |
| `data-transfer-intra-region` | `AWSDataTransfer` | `measured.region` | Cross-AZ (`IntraRegion`) data transfer within the Region | one |

- **Rule set history:** Version 1 (2026-11-11, used in the 2026-11-26 fixed sample) held 8 rules total (7 in `measured.region` plus the global free tier). Version 2 (2026-12-02) narrowed `gp3` rules to single-AZ and added `io2`, S3 Express One Zone, and `IntraRegion` transfer. That brought the set to 14 rules total (13 in `measured.region` plus the global free tier). Version 3 (2026-12-07) kept those 14 rules and extended `ec2-instance-on-demand-linux` to all six Regions in `measured.remote_regions`.
- **Schedule inputs:** `measured.instance_types` lists all primary and AZ-probe instance types in `measured.region`. `measured.remote_regions` lists each remote Region (`us-east-1`, `us-west-2`, `eu-west-1`, `eu-central-1`, `ap-northeast-1`, and `ap-southeast-1`) and its measured instance types.
- **Strict counts:** If any rule matches an unexpected product count, the fetch stops without writing a file.
- **Immutable rule versions:** LedgerMath never modifies a published rule set. Any rule change increments `rules.version` in new price files.

## Region, currency, and units

Every file records Region, currency, and units exactly as AWS publishes them.

- **Regions:** Under rule set version 3, `ec2-instance-on-demand-linux` selects records in both `measured.region` (`us-east-2`) and every Region in `measured.remote_regions` (7 Regions total). All EBS, S3, and regional transfer rules select records for `measured.region` (`us-east-2`), while the global free tier covers all Regions together. Files built with rule set versions 1 and 2 cover `measured.region` (`us-east-2`) only.
- **Currency:** Each `pricePerUnit` object maps currency codes to numeric strings, exactly as AWS writes them. Every published price uses `USD` only.
- **Units:** Each price dimension states its `unit` and optional `description` in AWS wording. LedgerMath does not interpret either field.

In the 2026-11-26 sample (`https://api.ledgermath.com/v1/prices/2026-11-26.json`, rule set version 1), the rules produce these units and descriptions:

| Rule | `unit` | Example AWS `description` |
|---|---|---|
| `ec2-instance-on-demand-linux` | `Hrs` | `"$0.096 per On Demand Linux m5.large Instance Hour"` |
| `ebs-gp3-storage` | `GB-Mo` | `"$0.08 per GB-month of General Purpose (gp3) provisioned storage - US East (Ohio)"` |
| `ebs-gp3-iops` | `IOPS-Mo` | `"$0.005 per provisioned IOPS-month of gp3 - US East (Ohio)"` |
| `ebs-gp3-throughput` | `GiBps-mo` | `"$0.04 per provisioned MiBps-month of gp3 - US East (Ohio)"` |
| `s3-standard-storage` | `GB-Mo` | `"$0.023 per GB - first 50 TB / month of storage used"` |
| `s3-standard-requests` | `Requests` | `"$0.005 per 1,000 PUT, COPY, POST, or LIST requests"` |
| `data-transfer-out-to-internet` | `GB` | `"$0.090 per GB - first 10 TB / month data transfer out beyond the global free tier"` |
| `data-transfer-out-to-internet-global-free-tier` | `GB` | ``"$0 for 100GB of data transfer out to the internet, aggregated globally, each month"`` |

Always read `pricePerUnit` against `unit`, not against `description`. The description often states the same rate per a different quantity:

- The S3 Tier1 request rate is `0.0000050000` USD per `Requests`, while the description says "$0.005 per 1,000 requests".
- The gp3 throughput rate is `40.9600000000` USD per `GiBps-mo`, while the description says "$0.04 per MiBps-month" (`40.96 / 1024 = 0.04`). LedgerMath keeps both fields verbatim.

**How many bytes are in an AWS "GB"?** Price files preserve `GB`, `GB-Mo`, and `GiBps-mo` as AWS writes them. Neither the price file nor LedgerMath defines whether an AWS GB equals 10^9 or 2^30 bytes. Check AWS documentation for billing definitions. In the transfer tiers, AWS describes the first tier as "first 10 TB / month" and sets `endRange` to `10240`. When converting from another unit like GiB, convert into `GB` and state your conversion explicitly as an assumption (for example, "GB read as 10^9 bytes").

## Tiers

In the 2026-11-26 file, each tiered price appears as one product with a single On-Demand term containing one price dimension per tier. Each tier carries its own rate code, `beginRange`, `endRange`, and price. For S3 Standard storage and data transfer out, the final tier sets `endRange` to `Inf`. The global free tier has a single range ending at `100`:

| Product | `unit` | Tiers (`beginRange` to `endRange`) |
|---|---|---|
| S3 Standard storage | `GB-Mo` | 0 to 51200, 51200 to 512000, 512000 to Inf |
| Data transfer out to the internet | `GB` | 0 to 10240, 10240 to 51200, 51200 to 153600, 153600 to Inf |
| Global free tier of data transfer out | `GB` | 0 to 100, at 0 USD |

AWS descriptions state these tiers per month and describe the first regional transfer tier as "beyond the global free tier". LedgerMath does not apply tiers or define AWS billing rules. When an estimate spans multiple tiers, cite the price and bounds of each tier.

**The global free tier and regional tiers.** The price file records only these facts:

- The free tier price dimension includes an `appliesTo` array of SKUs. In the 2026-11-26 file, it lists 143 SKUs, including `36H7S3NU9B7S3UT5` (the Region data transfer product). That match shows the free tier covers regional outbound transfer. The other SKUs are not selected by any rule, so the file does not describe them.
- AWS wording suggests an order between the two products:

> "$0 for 100GB of data transfer out to the internet, aggregated globally, each month"
> "$0.090 per GB - first 10 TB / month data transfer out beyond the global free tier"

- Even so, the first regional tier still starts with `beginRange` equal to `0`.
- Neither record specifies how AWS billing combines the two tiers. Any estimate that combines them must state the ordering as an assumption.

## Finding a price

Look up prices by rule name and Region instead of searching AWS text. Each entry in `sources[]` represents one `(offer, Region)` AWS offer file. Under rule set version 3, `AmazonEC2` appears once for `measured.region` and once per Region in `measured.remote_regions`. Match your target Region using `sources[].url` or `products[<sku>].attributes.regionCode`. Inside that source, `sources[].selections[]` lists each `rule`, its `selects` summary, and its matched `skus`. Read the product at `sources[].products[<sku>]` and its prices under `sources[].terms.OnDemand[<sku>]`. Each On-Demand term lives at `<sku>.<offerTermCode>`, with one price dimension per rate code under `priceDimensions`.

Text search matches unrelated products. For example, searching for "storage" in the 2026-11-26 file matches:

- The S3 Standard storage product (`productFamily` `Storage`, offer `AmazonS3`), selected by `s3-standard-storage`.
- The gp3 volume product (`productFamily` `Storage`, offer `AmazonEC2`), selected by `ebs-gp3-storage`.
- Every EC2 instance product, because each carries a `storage` attribute (such as `"EBS only"` or `"1 x 1875 NVMe SSD"`), plus `i4i.2xlarge` with `instanceFamily` `"Storage optimized"`.

Instance products also carry AWS catalog attributes such as `vcpu` (`"8"`) and `memory` (`"64 GiB"`) for `i4i.2xlarge`. Treat these as AWS catalog text, not measurements. Some attributes omit units of time, such as `networkPerformance` (`"12500 Megabit"`) on `c6i.8xlarge`.

## Citing a price

The table of contents schema (`https://api.ledgermath.com/v1/schemas/index.schema.json`) defines how to cite a price:

> A price is cited by the price file's path (path), the SKU and the rate code.

For example, here is the citation for an `m5.large` hour ($0.096) from the 2026-11-11 file:

```
prices/2026/11/11/aws.json, SKU 8D49XP354UEYTHGM, rate code 8D49XP354UEYTHGM.JRTCKXETXF.6YS6EN2CT7
```

- A rate code has the form `<sku>.<offerTermCode>.<code>`. Each term lives under `<sku>.<offerTermCode>`, and each price dimension lives under its rate code.
- Inside the source containing that SKU, the citation resolves to one exact object: `terms.OnDemand[<sku>][<sku>.<offerTermCode>].priceDimensions[<rate code>]`. That object provides `unit`, `pricePerUnit`, and any `beginRange`, `endRange`, or `description`.
- The `path` embeds the date of the price file. Remember that `path` is a citation name, not a URL. Fetch the file at `https://api.ledgermath.com/v1/prices/<yyyy>-<mm>-<dd>.json` (see [Where the files are](#where-the-files-are)).
- Cite each tier by its rate code, and cite its bounds from `beginRange` and `endRange` on that price dimension.

## Whether a price changed

To check whether a price changed between two days, compare `pricePerUnit` for the same rate code in both files. Each term also includes the AWS `effectiveDate` field, copied verbatim. LedgerMath does not interpret `effectiveDate`, and a newer `effectiveDate` does not mean the price changed. Between 2026-11-11 and 2026-11-26, `effectiveDate` on the three S3 terms moved from `2026-10-01T00:00:00Z` to `2026-11-01T00:00:00Z`, while every price remained identical.

## What is not held

If no rule in the rule set selects an AWS record, the price file omits it, even if AWS charges for it. Specifically, price files exclude:

- Non-On-Demand pricing: no Reserved Instances, Savings Plans, Spot prices, private or negotiated rates, or taxes. Live EC2 Spot prices for the 25 measured configurations appear separately under `derivations.probes_v1` from `ec2_launch_probe`.
- CDN pricing: no CloudFront rates and no transfer to CloudFront.
- Other data transfers: price files capture outbound internet transfer and `IntraRegion` (cross-AZ) transfer in `measured.region` (since rule set version 2). Inter-Region and S3-to-EC2 transfers do not appear.
- Other storage classes and volumes: price files capture S3 Standard, S3 Express One Zone, and single-AZ EBS `gp3` and `io2` (since rule set version 2). Other S3 storage classes, multi-AZ EBS, other EBS volume types, and EBS snapshots do not appear.
- Other instance configurations: no other operating systems, tenancies, or licenses, and no instance types outside the LedgerMath schedule.
- Non-EC2 remote Region prices and unscheduled Regions: rule set version 3 captures Linux On-Demand EC2 hourly prices across all 7 measured Regions (`measured.region` and `measured.remote_regions`). EBS, S3, and transfer rules cover `measured.region` (`us-east-2`) only, and Regions outside the schedule do not appear. Earlier files (rule set versions 1 and 2) cover `measured.region` only.
- AWS billing rules: price files do not specify per-second billing, minimum durations, or rounding. An instance price uses `Hrs`, and its description refers to an "Instance Hour".
- S3-specific outbound transfer records: outbound internet transfer comes from offer `AWSDataTransfer` (`fromRegionCode` `us-east-2`, `toLocation` `"External"`) and names no service. The file does not confirm whether AWS bills S3 downloads under that record.

Including a price does not mean LedgerMath benchmarks that operation. For example, the rules capture S3 COPY and LIST request prices even though no benchmark sends COPY or LIST requests.
