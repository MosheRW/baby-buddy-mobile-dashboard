# Release builds run R8. The function ids and the schema that Android indexes hold
# these class names as text, so the classes have to keep them.
-keep class expo.modules.appfunctions.** { *; }
