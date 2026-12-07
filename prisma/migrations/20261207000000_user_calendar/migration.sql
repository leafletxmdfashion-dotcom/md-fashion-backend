-- Each user chooses the calendar they see and enter dates in. Dates stay stored as AD.
CREATE TYPE "calendar" AS ENUM ('AD', 'BS');

ALTER TABLE "users" ADD COLUMN "calendar" "calendar" NOT NULL DEFAULT 'AD';
