import { Injectable, Logger } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * S3-compatible object storage. MinIO in development, any S3 provider in
 * production — the only difference is configuration (ADR 0001).
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly client: S3Client;
  private readonly bucket: string;
  private bucketReady = false;

  constructor() {
    this.bucket = process.env.S3_BUCKET ?? 'pgautohub';
    this.client = new S3Client({
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
      region: process.env.S3_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? 'pgautohub',
        secretAccessKey: process.env.S3_SECRET_KEY ?? 'pgautohub_dev',
      },
      // MinIO serves buckets as a path, not a subdomain.
      forcePathStyle: true,
    });
  }

  /** Creates the bucket on first use so a fresh dev machine needs no setup. */
  async ensureBucket(): Promise<void> {
    if (this.bucketReady) return;
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        this.logger.log(`Created bucket ${this.bucket}`);
      } catch (err) {
        // A concurrent worker may have won the race; a later put will surface
        // any genuine problem.
        this.logger.warn(`Could not create bucket ${this.bucket}: ${String(err)}`);
      }
    }
    this.bucketReady = true;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.ensureBucket();
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async get(key: string): Promise<Buffer> {
    await this.ensureBucket();
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const bytes = await result.Body?.transformToByteArray();
    if (!bytes) throw new Error(`Object ${key} has no body`);
    return Buffer.from(bytes);
  }

  /** Like get, but a missing object is null rather than an error. */
  async getIfExists(key: string): Promise<Buffer | null> {
    try {
      return await this.get(key);
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  /** The bucket name, for operator messages (never a secret). */
  bucketName(): string {
    return this.bucket;
  }

  async delete(key: string): Promise<void> {
    await this.ensureBucket();
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /**
   * Time-limited URL for admin previews. Originals are never public: the
   * storefront is served derivatives only (docs/modules/media.md).
   */
  async signedUrl(key: string, expiresInSeconds = 300): Promise<string> {
    await this.ensureBucket();
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: expiresInSeconds,
    });
  }

  /** Stable public URL for a derivative, served by the CDN in production. */
  publicUrl(key: string): string {
    const base = (
      process.env.S3_PUBLIC_URL ??
      `${process.env.S3_ENDPOINT ?? 'http://localhost:9000'}/${this.bucket}`
    ).replace(/\/+$/, '');
    return `${base}/${key}`;
  }
}
