import { pool } from "../common/database.js";

export const markRiderOfflineIfVersionMatches = async (
  riderId: string,
  userId: string,
  locationVersion: string,
): Promise<boolean> => {
  const result = await pool.query(
    `UPDATE riders
     SET online = FALSE,
         updated_at = NOW()
     WHERE id = $1
       AND user_id = $2
       AND location_version = $3`,
    [riderId, userId, locationVersion],
  );

  return (result.rowCount ?? 0) > 0;
};