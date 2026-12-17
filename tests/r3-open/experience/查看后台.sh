#!/bin/bash
exec bash "$(dirname "$(realpath "$0")")/control.sh" status
