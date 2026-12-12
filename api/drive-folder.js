import { handleDriveFolder } from './_pdf-shared.js';

export default async function handler(req, res) {
  return handleDriveFolder(req, res);
}
