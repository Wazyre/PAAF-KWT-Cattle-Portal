// GET /r/<token>/receipt.pdf: the same PDF as /r/<token>/pdf, at an address that ends in ".pdf" like the files Sahel's own
// "download" buttons open. This is the address sent in the Sahel message: it opens the document directly, with no page in between.
export const dynamic = "force-dynamic";
export { GET } from "../pdf/route";
