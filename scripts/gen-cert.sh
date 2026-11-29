#!/bin/sh
# сертификаты для HTTPS-шлюза: свой удостоверяющий центр (ca.crt ставится на устройства)
# и сертификат сервера для localhost и IP-адресов компьютера в сети
# использование: ./scripts/gen-cert.sh [дополнительный IP ...]
set -eu
cd "$(dirname "$0")/.."
mkdir -p certs
chmod 700 certs
cd certs

if [ ! -f ca.key ]; then
  openssl req -x509 -newkey rsa:3072 -nodes -keyout ca.key -out ca.crt -days 3650 -sha256 \
    -subj "/O=TechnoProkat/CN=TechnoProkat local CA" 2>/dev/null
  echo "Создан удостоверяющий центр certs/ca.crt"
fi

lan=$( (ipconfig getifaddr en0 || ipconfig getifaddr en1 || hostname -I | cut -d' ' -f1) 2>/dev/null || true)
san="DNS:localhost,IP:127.0.0.1"
for ip in $lan "$@"; do san="$san,IP:$ip"; done

openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=technoprokat" 2>/dev/null
printf "subjectAltName=%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n" "$san" > server.ext
# не более 825 суток – иначе iOS не доверяет сертификату
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt \
  -days 825 -sha256 -extfile server.ext 2>/dev/null
rm -f server.csr server.ext
chmod 600 ca.key server.key
chmod 644 ca.crt server.crt
echo "Сертификат сервера: $san"
