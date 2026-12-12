import { handlePdfVerify } from './_pdf-shared.js';

export default async function handler(req, res) {
  return handlePdfVerify(req, res);
}
