import sys

import gi

gi.require_version("Secret", "1")
from gi.repository import Secret


def login_collection(service):
    for collection in service.get_collections() or []:
        if collection.get_object_path() == "/org/freedesktop/secrets/collection/login":
            return collection
    return Secret.Collection.for_alias_sync(service, "login", Secret.CollectionFlags.NONE, None)


def main():
    action, name, account = sys.argv[1:]
    service = Secret.Service.get_sync(Secret.ServiceFlags.LOAD_COLLECTIONS, None)
    collection = login_collection(service)
    if collection is None:
        return 1
    if action == "available":
        sys.stdout.write("login")
        return 0
    if collection.get_locked():
        service.unlock_sync([collection], None)
        if collection.get_locked():
            return 1
    attributes = {"service": name, "username": account}
    if action == "write":
        value = Secret.Value.new(sys.stdin.buffer.read().decode("utf-8"), -1, "text/plain; charset=utf-8")
        item = Secret.Item.create_sync(
            collection, None, attributes, "AGY Lab Google 登录", value, Secret.ItemCreateFlags.REPLACE, None
        )
        return 0 if item else 1
    flags = Secret.SearchFlags.UNLOCK | Secret.SearchFlags.LOAD_SECRETS if action == "read" else Secret.SearchFlags(0)
    items = collection.search_sync(None, attributes, flags, None)
    if items:
        if action == "remove":
            return 0 if items[0].delete_sync(None) else 1
        if action == "read":
            value = items[0].get_secret()
            if value is None:
                return 1
            sys.stdout.buffer.write(value.get())
    return 0


if __name__ == "__main__":
    sys.exit(main())
