# Model cards

One card for each AI model that runs in MedImg. MedImg is a research and education demo. Its results are not a
diagnosis, and it is not a medical device.

| Card | Code | Version | What it is |
| --- | --- | --- | --- |
| [`cxr-multilabel.md`](cxr-multilabel.md) | `cxr-multilabel` | `0.1.0-xrv` | Chest X-ray, 18 findings, Grad-CAM heatmaps, input check (TorchXRayVision) |
| [`ct-totalseg.md`](ct-totalseg.md) | `ct-totalseg` | `2.18.0-fast` | CT organ segmentation, 21 structures (TotalSegmentator, `--fast`) |

## Rules

- A card changes in the same pull request as its model.
- Every licence, term and upstream figure on a card is a quotation with a link and the date it was read. Where the
  source says nothing, the card says "Not stated by the source."
- MedImg's own numbers are only those it measured (the input-check results and the CT time and memory). Cards say
  that MedImg has not evaluated the diagnostic accuracy of the models.
- Each card starts with a front matter block (`code`, `version`, `pins`, and for the X-ray card
  `input_check_version` and `feat_dist_max`). A script in `tools/` compares it with the code, and its sections follow
  a fixed order.
- Only models that run have a card.
