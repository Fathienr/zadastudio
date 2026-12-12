import { handlePdfProxy } from './_pdf-shared.js';

export default async function handler(req, res) {
  return handlePdfProxy(req, res);
}
