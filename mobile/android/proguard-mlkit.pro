# The QR scanner (ML Kit) creates its "registrar" classes by name, through their empty constructor. The rule that ships
# with ML Kit keeps only the class names, and the R8 version used here then removes the constructors: opening the
# scanner crashed the app with a NullPointerException. Keep the constructors too.
-keep class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }
