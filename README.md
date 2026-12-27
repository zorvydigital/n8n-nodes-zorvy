# n8n-nodes-zorvy

An [n8n](https://n8n.io) community node that makes PDFs with Zorvy: invoices, proposals,
certificates and reports, from a template and your data.

## Installation

In n8n, open **Settings > Community nodes**, choose **Install** and enter `n8n-nodes-zorvy`.
See [n8n's guide](https://docs.n8n.io/integrations/community-nodes/installation/) for other ways.

## Credentials

1. In the Zorvy dashboard, open **API keys** and create a key with permission to render.
2. In n8n, create a **Zorvy API** credential with the key. The **API URL** is already
   filled in with `https://api.zorvy.app`.

n8n tests the key when you save it. A key without permission to render fails the test.

## Operations

| Operation  | What it does                                        |
| ---------- | --------------------------------------------------- |
| Create PDF | Sends your data to a template and waits for the PDF |
| Get PDF    | Retrieves a PDF that was started earlier, by its ID |

Both return the PDF as a **file**, for the next step to attach, upload or save, or as a **link**.
The link works without signing in, so treat it like the document. It stops working after a
short time; **Get PDF** gives a new one until Zorvy deletes the PDF (`expires_at`).

### Data

**Data** is a JSON object with the template's field names. By default it is the incoming item.
To see an example, open the template in the Zorvy dashboard. Fields the template does not know
are refused, so use an **Edit Fields** step, or write the object out:

```json
{
	"title": "Weekly report",
	"language": "en",
	"markdown": "{{ $json.summary }}"
}
```

If the text can contain quotation marks or line breaks, use one expression for the whole
object, which takes care of them:

```
{{ { title: 'Weekly report', language: 'en', markdown: $json.summary } }}
```

### Options

| Option              |                                                                           |
| ------------------- | ------------------------------------------------------------------------- |
| File Name           | Name of the output file. By default, the PDF's ID                         |
| Template Version    | Keeps using one version when the template changes                         |
| Wait Time (Seconds) | 60 by default, 300 at most. With 0, **Create PDF** returns the ID at once |

## Example: answer a web request with a PDF

1. **Webhook**: method `POST`, respond **When Last Node Finishes**, with **First Entry Binary**.
2. **Zorvy**: operation **Create PDF**, a template, and `{{ $json.body }}` as **Data**.

## Good to know

- Each item makes one PDF, and each PDF counts towards your Zorvy plan. Items are done one after
  the other. If one fails, the rest are not made, unless the node's **On Error** setting says to
  continue.
- If Zorvy is busy, the node waits and tries again without making a second PDF. n8n's own
  **Retry On Fail** starts over and can make, and count, another one.
- If the PDF is not ready in time, the node stops with an error that has the ID for **Get PDF**.

## Compatibility

Tested with n8n 3.6.8.

## License

[MIT](LICENSE)
