CREATE TABLE "NativeFileDescription" (
    "fileId" UUID NOT NULL,
    "columns" JSONB NOT NULL,
    CONSTRAINT "NativeFileDescription_pkey" PRIMARY KEY ("fileId"),
    CONSTRAINT "NativeFileDescription_fileId_fkey" FOREIGN KEY ("fileId")
        REFERENCES "DeclarationFile"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
