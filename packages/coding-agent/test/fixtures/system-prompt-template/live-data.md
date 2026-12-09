TOOLS={{ tools | join(",") }}
COMMANDS={% for command in mountedCommands %}{{ "," if not loop.first }}{{ command.name }}={{ command.summary }}{% endfor %}
DOCS={{ toolCommandDocs }}
