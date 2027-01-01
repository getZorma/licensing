<?php

declare(strict_types=1);

/**
 * Zorma license client for PHP 8.1+ (extensions: curl, sodium).
 * Copyright (c) 2027 IT-Solutions Robin Wolff (Zorma), SPDX-License-Identifier: MIT (https://opensource.org/license/mit)
 * Copy this file into your project. Usage: see README.md of zorma-licensing.
 */
final class ZormaLicense
{
    private const GRACE = 3 * 86400;
    private const REFRESH = 3600;
    private const RETRY = 60;

    /** active, expired, suspended, mismatch, invalid or unreachable */
    public readonly string $status;
    /** @var string[] For "mismatch": which of ip, domain, path differ. */
    public readonly array $reasons;
    /** Unix time, or null for no expiry. */
    public readonly ?int $expiresAt;

    private function __construct(private readonly ?array $payload, int $now)
    {
        $this->reasons = $payload['reasons'] ?? [];
        $this->expiresAt = $payload['expires_at'] ?? null;
        $this->status = match (true) {
            $payload === null => 'unreachable',
            $payload['status'] !== 'active' => $payload['status'],
            $this->expiresAt !== null && $now >= $this->expiresAt => 'expired',
            abs($now - $payload['issued_at']) > self::GRACE => 'unreachable',
            default => 'active',
        };
    }

    /** False: the product must not be used at all. */
    public function active(): bool
    {
        return $this->status === 'active';
    }

    /** The limit, or null for unlimited. Throws if the product has no such limit. */
    public function limit(string $name): ?int
    {
        if (($this->payload['type'] ?? null) === 'instance') {
            return null;
        }
        $limits = $this->payload['limits'] ?? [];
        if (!array_key_exists($name, $limits)) {
            throw new InvalidArgumentException("Unknown license limit \"$name\"");
        }
        return $limits[$name];
    }

    /** May one more be created, given how many exist now? */
    public function canAdd(string $name, int $current): bool
    {
        if (!$this->active()) {
            return false;
        }
        $limit = $this->limit($name);
        return $limit === null || $current < $limit;
    }

    /**
     * @param string $publicKey From the "Produkte" page. Hard-code it, never read it from a config file.
     * @param string $cacheDir  Writable, persistent, not reachable from the web.
     */
    public static function check(
        string $server,
        string $publicKey,
        string $product,
        string $key,
        string $domain,
        string $path,
        string $cacheDir,
    ): self {
        $request = ['key' => $key, 'product' => $product, 'domain' => $domain, 'path' => $path];
        $file = $cacheDir . '/license-' . hash('sha256', serialize($request)) . '.json';
        $now = time();

        $cache = is_file($file) ? json_decode((string) file_get_contents($file), true) : null;
        $cached = self::open($cache, $publicKey, $request);
        $license = new self($cached, $now);
        $age = $now - ($cache['attempted_at'] ?? 0);
        if ($age >= 0 && $age < ($license->active() && $cache['ok'] ? self::REFRESH : self::RETRY)) {
            return $license;
        }

        // Mark the attempt first, so parallel requests keep using the cache instead of waiting too.
        if ($cached !== null) {
            self::save($file, $cache, $now, false);
        }
        $nonce = bin2hex(random_bytes(16));
        $signed = self::post($server . '/api/v1/check', $request + ['nonce' => $nonce]);
        $payload = self::open($signed, $publicKey, $request);
        if ($payload !== null && $payload['nonce'] === $nonce) {
            self::save($file, $signed, $now, true);
            return new self($payload, $now);
        }
        error_log('License check failed: no valid answer from ' . $server);
        if ($cached === null) {
            self::save($file, null, $now, false);
        }
        return $license;
    }

    private static function post(string $url, array $body): ?array
    {
        $curl = curl_init($url);
        curl_setopt_array($curl, [
            CURLOPT_POSTFIELDS => json_encode($body, JSON_THROW_ON_ERROR),
            CURLOPT_HTTPHEADER => ['Content-Type: application/json'],
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 5,
        ]);
        $answer = curl_exec($curl);
        $data = is_string($answer) ? json_decode($answer, true) : null;
        return is_array($data) ? $data : null;
    }

    /** Returns the payload if the signature is valid and it belongs to this installation. */
    private static function open(mixed $signed, string $publicKey, array $request): ?array
    {
        if (!is_string($signed['payload'] ?? null) || !is_string($signed['signature'] ?? null)) {
            return null;
        }
        $signature = (string) base64_decode($signed['signature'], true);
        if (strlen($signature) !== SODIUM_CRYPTO_SIGN_BYTES
            || !sodium_crypto_sign_verify_detached($signature, $signed['payload'], base64_decode($publicKey))) {
            return null;
        }
        $payload = json_decode(base64_decode($signed['payload']), true);
        foreach ($request as $name => $value) {
            if ($payload[$name] !== $value) {
                return null;
            }
        }
        return $payload;
    }

    private static function save(string $file, ?array $signed, int $now, bool $ok): void
    {
        if (!is_dir(dirname($file)) && !@mkdir(dirname($file), 0700, true) && !is_dir(dirname($file))) {
            throw new RuntimeException('Cannot create license cache directory ' . dirname($file));
        }
        $temp = $file . '.' . bin2hex(random_bytes(6));
        $data = json_encode([
            'payload' => $signed['payload'] ?? null,
            'signature' => $signed['signature'] ?? null,
            'attempted_at' => $now,
            'ok' => $ok,
        ]);
        if (file_put_contents($temp, $data) === false || !chmod($temp, 0600) || !rename($temp, $file)) {
            throw new RuntimeException("Cannot write license cache $file");
        }
    }
}
